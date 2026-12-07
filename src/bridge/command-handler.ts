import type { BotConfigBase } from '../config.js';
import type { Logger } from '../utils/logger.js';
import type { IncomingMessage } from '../types.js';
import type { IMessageSender } from './message-sender.interface.js';
import { resolveEngineName, SessionManager } from '../engines/index.js';
import type { EngineName } from '../engines/index.js';
import type { SessionSummary } from '../engines/claude/session-lister.js';
import { MemoryClient } from '../memory/memory-client.js';
import { AuditLogger } from '../utils/audit-logger.js';
import type { DocSync } from '../sync/doc-sync.js';

export class CommandHandler {
  private docSync: DocSync | null = null;

  constructor(
    private config: BotConfigBase,
    private logger: Logger,
    private sender: IMessageSender,
    private sessionManager: SessionManager,
    private memoryClient: MemoryClient,
    private audit: AuditLogger,
    private getRunningTask: (chatId: string) => { startTime: number } | undefined,
    private stopTask: (chatId: string) => void,
    /**
     * Drain the chat's queued-message buffer, returning the number of
     * messages discarded. Called from /stop so the user's "stop" intent
     * isn't immediately undone by the next queued message — without this
     * the bridge's processQueue would start the next one as soon as the
     * aborted task's finally block runs.
     */
    private clearQueue: (chatId: string) => number,
    /**
     * Release the persistent Claude process associated with this chat
     * (no-op if the persistent-executor feature flag is off or no
     * executor exists). Called on /reset so teammates and /goal state
     * tied to the old session are torn down with the conversation.
     */
    private releaseExecutor: (chatId: string, reason: string) => Promise<void>,
    /**
     * List the recent Claude sessions for this chat's working directory
     * (newest first). Backs the direct `/resume <id>` form. Read-only.
     */
    private listSessions: (chatId: string) => SessionSummary[],
    /**
     * Swap the chat into a previous Claude session: re-point the sessionId,
     * reset usage counters, release the persistent executor so the next turn
     * resumes via `claude --resume`. Backs both `/resume` forms.
     */
    private applyResume: (chatId: string, sessionId: string) => Promise<void>,
    /**
     * Number of scheduled tasks still waiting in the chat queue. /stop and
     * /reset deliberately keep them (clearQueue only drops user messages),
     * so the notice tells the user they will run next.
     */
    private countScheduledQueued: (chatId: string) => number = () => 0,
    /**
     * Abort an in-flight continuation burst (the agent writing up a finished
     * background task). Returns true if one was running. /stop uses it when
     * no user task is running.
     */
    private stopContinuation: (chatId: string) => boolean = () => false,
  ) {}

  private keptScheduledNote(chatId: string): string {
    const n = this.countScheduledQueued(chatId);
    return n > 0 ? `\n\n⏰ 队列中保留了 **${n}** 个定时任务，会接着执行。` : '';
  }

  /** Set the doc sync service (optional, only available for Feishu bots). */
  setDocSync(docSync: DocSync): void {
    this.docSync = docSync;
  }

  /** Returns true if the message was handled as a command, false otherwise. */
  async handle(msg: IncomingMessage): Promise<boolean> {
    const { text } = msg;
    if (!text.startsWith('/')) return false;

    const { userId, chatId } = msg;
    const [cmd] = text.split(/\s+/);

    this.audit.log({ event: 'command', botName: this.config.name, chatId, userId, prompt: cmd });

    switch (cmd.toLowerCase()) {
      case '/help':
        await this.sender.sendTextNotice(chatId, '📖 Help', [
          '**Bot Commands:**',
          '`/reset` - Clear session, start fresh',
          '`/stop` - Abort current running task',
          '`/status` - Show current session info',
          '`/model` - Show current engine/model; `/model list` - Available options',
          '`/model claude`, `/model deepseek`, or `/model minimax` - Switch engine (resets session)',
          '`/model <name>` - Set model for current engine',
          '`/resume` - List & switch to a previous Claude session (Claude only)',
          '`/resume <id>` - Resume a session directly by id prefix',
          '`/memory` - Memory document commands',
          '`/help` - Show this help message',
          '',
          '**Agent Commands:**',
          '`/goal <description>` - Set a goal the agent keeps pursuing across turns',
          '`/goal status|clear` - Show or clear the current goal',
          '`/background <prompt>` - Run a task in the background while you continue chatting',
          '',
          '**Usage:**',
          'Send any text message to start a conversation with the configured agent engine.',
          'Each chat has an independent session with a fixed working directory.',
          '',
          '**Memory Commands:**',
          '`/memory list` - Show folder tree',
          '`/memory search <query>` - Search documents',
          '`/memory status` - Server health check',
          '',
          '**Sync Commands:**',
          '`/sync` - Sync MetaMemory to Feishu Wiki',
          '`/sync status` - Show sync status',
        ].join('\n'));
        return true;

      case '/reset': {
        // Read now: by the time the notice goes out (after releaseExecutor) a
        // kept scheduled task may already have started. clearQueue below only
        // drops user messages, so the count is the same before and after it.
        const resetKeptNote = this.keptScheduledNote(chatId);
        {
          const task = this.getRunningTask(chatId);
          const cleared = this.clearQueue(chatId);
          if (task) {
            this.audit.log({
              event: 'task_stopped',
              botName: this.config.name,
              chatId,
              userId,
              durationMs: Date.now() - task.startTime,
              meta: { reason: 'reset', clearedQueue: cleared },
            });
            this.stopTask(chatId);
          } else if (cleared > 0) {
            this.audit.log({
              event: 'queue_cleared',
              botName: this.config.name,
              chatId,
              userId,
              meta: { reason: 'reset', clearedQueue: cleared },
            });
          }
        }
        this.sessionManager.resetSession(chatId);
        // Tear down the persistent Claude process for this chat (Stage 3b).
        // Otherwise the old long-lived executor would keep running with its
        // stale (now-cleared) sessionId mapping. No-op when persistent mode
        // is off. Best-effort — log but don't fail the /reset on shutdown errors.
        try {
          await this.releaseExecutor(chatId, 'reset-command');
        } catch (err) {
          this.logger.warn({ err, chatId }, 'Failed to release persistent executor on /reset');
        }
        await this.sender.sendTextNotice(chatId, '✅ Session Reset', `Conversation cleared. Working directory preserved.${resetKeptNote}`, 'green');
        return true;
      }

      case '/stop': {
        const task = this.getRunningTask(chatId);
        // Always drain the queue first — otherwise the running task's
        // finally block immediately picks the next queued message via
        // processQueue and the user's "stop" intent silently fails.
        const cleared = this.clearQueue(chatId);
        if (task) {
          this.audit.log({ event: 'task_stopped', botName: this.config.name, chatId, userId, durationMs: Date.now() - task.startTime, meta: { clearedQueue: cleared } });
          this.stopTask(chatId);
          const body = cleared > 0
            ? `Current task aborted. Discarded **${cleared}** queued message${cleared === 1 ? '' : 's'}.`
            : 'Current task has been aborted.';
          await this.sender.sendTextNotice(chatId, '🛑 Stopped', body + this.keptScheduledNote(chatId), 'orange');
        } else if (this.stopContinuation(chatId)) {
          this.audit.log({ event: 'task_stopped', botName: this.config.name, chatId, userId, meta: { continuation: true, clearedQueue: cleared } });
          const body = cleared > 0
            ? `Background follow-up aborted. Discarded **${cleared}** queued message${cleared === 1 ? '' : 's'}.`
            : 'Background follow-up has been aborted.';
          await this.sender.sendTextNotice(chatId, '🛑 Stopped', body + this.keptScheduledNote(chatId), 'orange');
        } else if (cleared > 0) {
          // No running task but queued messages existed — clear them too.
          this.audit.log({ event: 'queue_cleared', botName: this.config.name, chatId, userId, meta: { clearedQueue: cleared } });
          await this.sender.sendTextNotice(
            chatId,
            '🛑 Queue Cleared',
            `No task was running. Discarded **${cleared}** queued message${cleared === 1 ? '' : 's'}.`,
            'orange',
          );
        } else {
          await this.sender.sendTextNotice(chatId, 'ℹ️ No Running Task', 'There is no task to stop.', 'blue');
        }
        return true;
      }

      case '/status': {
        const session = this.sessionManager.getSession(chatId);
        const isRunning = !!this.getRunningTask(chatId);
        const botEngine = resolveEngineName(this.config);
        const activeEngine = session.engine ?? botEngine;
        const defaultModel = this.defaultModelForEngine(activeEngine) || '_default_';
        const activeModel = session.model || defaultModel;
        await this.sender.sendTextNotice(chatId, '📊 Status', [
          `**User:** \`${userId}\``,
          `**Engine:** \`${activeEngine}\`${session.engine ? ' (session override)' : ''}`,
          `**Working Directory:** \`${session.workingDirectory}\``,
          `**Session:** ${session.sessionId ? `\`${session.sessionId.slice(0, 8)}...\`` : '_None_'}`,
          `**Model:** \`${activeModel}\`${session.model ? ' (session override)' : ''}`,
          `**Running:** ${isRunning ? 'Yes ⏳' : 'No'}`,
        ].join('\n'));
        return true;
      }

      case '/memory': {
        const args = text.slice('/memory'.length).trim();
        await this.handleMemoryCommand(chatId, args);
        return true;
      }

      case '/sync': {
        const args = text.slice('/sync'.length).trim();
        await this.handleSyncCommand(chatId, args);
        return true;
      }

      case '/model': {
        const args = text.slice('/model'.length).trim();
        await this.handleModelCommand(chatId, args);
        return true;
      }

      case '/resume': {
        const arg = text.slice('/resume'.length).trim();
        await this.handleResumeCommand(msg, arg);
        return true;
      }

      default:
        // Unrecognized /xxx commands — not handled here, pass through to Claude
        return false;
    }
  }

  private async handleMemoryCommand(chatId: string, args: string): Promise<void> {
    const [subCmd, ...rest] = args.split(/\s+/);

    if (!subCmd) {
      await this.sender.sendTextNotice(
        chatId,
        '📝 Memory',
        'Usage:\n- `/memory list` — Show folder tree\n- `/memory search <query>` — Search documents\n- `/memory status` — Health check',
      );
      return;
    }

    try {
      switch (subCmd.toLowerCase()) {
        case 'list': {
          const tree = await this.memoryClient.listFolderTree();
          const formatted = this.memoryClient.formatFolderTree(tree);
          await this.sender.sendTextNotice(chatId, '📂 Memory Folders', formatted);
          break;
        }
        case 'search': {
          const query = rest.join(' ').trim();
          if (!query) {
            await this.sender.sendTextNotice(chatId, '📝 Memory', 'Usage: `/memory search <query>`');
            return;
          }
          const results = await this.memoryClient.search(query);
          const formatted = this.memoryClient.formatSearchResults(results);
          await this.sender.sendTextNotice(chatId, `🔍 Search: ${query}`, formatted);
          break;
        }
        case 'status': {
          const health = await this.memoryClient.health();
          await this.sender.sendTextNotice(
            chatId,
            '📝 Memory Status',
            `Status: ${health.status}\nDocuments: ${health.document_count}\nFolders: ${health.folder_count}`,
            'green',
          );
          break;
        }
        default:
          await this.sender.sendTextNotice(chatId, '📝 Memory', `Unknown sub-command: \`${subCmd}\`\nUse \`/memory\` for help.`, 'orange');
      }
    } catch (err: any) {
      this.logger.error({ err, chatId }, 'Memory command error');
      await this.sender.sendTextNotice(chatId, '❌ Memory Error', `Failed to connect to memory server: ${err.message}`, 'red');
    }
  }

  private async handleSyncCommand(chatId: string, args: string): Promise<void> {
    if (!this.docSync) {
      await this.sender.sendTextNotice(chatId, '❌ Sync Unavailable', 'Wiki sync is not configured for this bot.', 'red');
      return;
    }

    const [subCmd] = args.split(/\s+/);

    if (!subCmd) {
      // Default: trigger full sync
      if (this.docSync.isSyncing()) {
        await this.sender.sendTextNotice(chatId, '⏳ Sync In Progress', 'A sync is already running. Please wait.', 'orange');
        return;
      }

      await this.sender.sendTextNotice(chatId, '🔄 Sync Started', 'Syncing MetaMemory documents to Feishu Wiki...', 'blue');

      try {
        const result = await this.docSync.syncAll();
        const lines = [
          `**Created:** ${result.created}`,
          `**Updated:** ${result.updated}`,
          `**Skipped:** ${result.skipped} (unchanged)`,
          `**Deleted:** ${result.deleted}`,
          `**Duration:** ${(result.durationMs / 1000).toFixed(1)}s`,
        ];
        if (result.errors.length > 0) {
          lines.push('', `**Errors (${result.errors.length}):**`);
          for (const err of result.errors.slice(0, 5)) {
            lines.push(`- ${err}`);
          }
          if (result.errors.length > 5) {
            lines.push(`- ... and ${result.errors.length - 5} more`);
          }
        }
        const color = result.errors.length > 0 ? 'orange' : 'green';
        await this.sender.sendTextNotice(chatId, '✅ Sync Complete', lines.join('\n'), color);
      } catch (err: any) {
        this.logger.error({ err, chatId }, 'Sync command error');
        await this.sender.sendTextNotice(chatId, '❌ Sync Failed', err.message, 'red');
      }
      return;
    }

    switch (subCmd.toLowerCase()) {
      case 'status': {
        const stats = this.docSync.getStats();
        const spaceId = stats.wikiSpaceId || 'Not configured';
        await this.sender.sendTextNotice(chatId, '📊 Sync Status', [
          `**Wiki Space:** \`${spaceId}\``,
          `**Synced Documents:** ${stats.documentCount}`,
          `**Synced Folders:** ${stats.folderCount}`,
          `**Currently Syncing:** ${this.docSync.isSyncing() ? 'Yes' : 'No'}`,
        ].join('\n'));
        break;
      }
      default:
        await this.sender.sendTextNotice(chatId, '📝 Sync', 'Usage:\n- `/sync` — Sync all documents to Feishu Wiki\n- `/sync status` — Show sync status', 'blue');
    }
  }

  private async handleModelCommand(chatId: string, args: string): Promise<void> {
    const session = this.sessionManager.getSession(chatId);
    const botEngine = resolveEngineName(this.config);
    const activeEngine = session.engine ?? botEngine;
    const botDefault = this.defaultModelForEngine(activeEngine);

    // No args — show current model
    if (!args) {
      const active = session.model || botDefault || '_default_';
      const exampleModels = this.exampleModelsForEngine(activeEngine);
      const lines = [
        `**Engine:** \`${activeEngine}\`${session.engine ? ' (session override)' : ''}`,
        `**Active:** \`${active}\`${session.model ? ' (session override)' : ''}`,
        `**Bot default:** \`${botDefault || '_unset_'}\``,
        '',
        'Usage:',
        '- `/model list` — Show available engines + models',
        '- `/model claude`, `/model deepseek`, or `/model minimax` — Switch engine (resets session)',
        `- \`/model <name>\` — Set session model (e.g. ${exampleModels})`,
        '- `/model reset` — Clear overrides, use bot defaults',
      ];
      await this.sender.sendTextNotice(chatId, '🤖 Model', lines.join('\n'));
      return;
    }

    const normalized = args.toLowerCase();

    // Engine switch — /model claude or /model deepseek
    if (isEngineName(normalized)) {
      if (activeEngine === normalized) {
        await this.sender.sendTextNotice(
          chatId,
          'ℹ️ Already using ' + normalized,
          `This chat is already on the \`${normalized}\` engine.`,
          'blue',
        );
        return;
      }
      this.sessionManager.setSessionEngine(chatId, normalized);
      await this.sender.sendTextNotice(
        chatId,
        `✅ Engine switched to ${normalized}`,
        [
          `Next message will run on the **${normalized}** engine.`,
          '',
          '_Session ID and model override cleared — a fresh conversation starts on the next turn._',
          this.authTipForEngine(normalized),
        ].join('\n'),
        'green',
      );
      return;
    }

    // List available models
    if (normalized === 'list' || normalized === 'ls') {
      const active = session.model || botDefault;
      const claudeModels = [
        { id: 'claude-fable-5', label: 'Fable 5', note: 'Most capable (Mythos-class) · 1M context · adaptive thinking · needs a plan that serves it' },
        { id: 'claude-opus-5', label: 'Opus 5', note: 'Claude 5 flagship · high capability' },
        { id: 'claude-sonnet-5', label: 'Sonnet 5', note: 'Claude 5 balanced · fast' },
        { id: 'claude-opus-4-8', label: 'Opus 4.8', note: 'Legacy high-capability · 200k context' },
        { id: 'claude-opus-4-8[1m]', label: 'Opus 4.8 (1M)', note: '1M context window' },
        { id: 'claude-opus-4-7', label: 'Opus 4.7', note: '200k context' },
        { id: 'claude-opus-4-7[1m]', label: 'Opus 4.7 (1M)', note: '1M context window' },
        { id: 'claude-opus-4-6', label: 'Opus 4.6', note: '200k context' },
        { id: 'claude-opus-4-6[1m]', label: 'Opus 4.6 (1M)', note: '1M context window' },
        { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', note: 'Balanced · 200k context' },
        { id: 'claude-sonnet-4-6[1m]', label: 'Sonnet 4.6 (1M)', note: '1M context window' },
        { id: 'claude-haiku-4-5', label: 'Haiku 4.5', note: 'Fastest · 200k context' },
      ];
      const minimaxModels = [
        { id: 'MiniMax-M3', label: 'MiniMax M3', note: 'Flagship · native vision' },
        { id: 'MiniMax-M2.5', label: 'MiniMax M2.5', note: 'Previous gen · cheaper' },
      ];
      const deepseekModels = [
        { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (1017)', note: 'Fast + cheap default · native vision' },
        { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', note: 'Stronger reasoning' },
      ];
      const models = activeEngine === 'deepseek' ? deepseekModels : activeEngine === 'minimax' ? minimaxModels : claudeModels;
      const header = activeEngine === 'deepseek'
        ? '**Available DeepSeek models:**'
        : activeEngine === 'minimax'
          ? '**Available MiniMax models:**'
          : '**Available Claude models:**';
      const lines = [
        `**Current engine:** \`${activeEngine}\`${session.engine ? ' (session override)' : ''}`,
        '',
        '**Engines:** `/model claude`, `/model deepseek`, or `/model minimax` to switch.',
        '',
        header,
        '',
      ];
      for (const m of models) {
        const marker = m.id === active ? ' ✅' : '';
        lines.push(`- \`${m.id}\` — ${m.label} · ${m.note}${marker}`);
      }
      lines.push('');
      if (activeEngine === 'claude') {
        lines.push('_Tip: Fable 5 uses its native 1M context. For Opus/Sonnet, append `[1m]` to enable the 1M context window._');
      }
      lines.push('Use `/model <name>` to set the model for the current engine.');
      await this.sender.sendTextNotice(chatId, '🤖 Available Models', lines.join('\n'));
      return;
    }

    // Reset — clear overrides (both engine AND model)
    if (normalized === 'reset' || normalized === 'clear' || normalized === 'default') {
      this.sessionManager.setSessionModel(chatId, undefined);
      this.sessionManager.setSessionEngine(chatId, undefined);
      const fallback = botDefault || '_default_';
      await this.sender.sendTextNotice(
        chatId,
        '✅ Overrides Cleared',
        `Session engine and model overrides cleared. Using bot defaults: engine \`${botEngine}\`, model \`${fallback}\`.`,
        'green',
      );
      return;
    }

    // Set the model (use only the first token, ignore trailing junk)
    const newModel = args.split(/\s+/)[0];
    this.sessionManager.setSessionModel(chatId, newModel, activeEngine);
    await this.sender.sendTextNotice(
      chatId,
      '✅ Model Set',
      `Session model set to \`${newModel}\` on engine \`${activeEngine}\`. It will take effect on the next message.`,
      'green',
    );
  }

  /**
   * `/resume <id-or-prefix>` — switch the chat directly into a previous Claude
   * session by (a prefix of) its session id. Bare `/resume` is intercepted by
   * the bridge picker before reaching here; we keep a usage notice as a
   * defensive fallback.
   *
   * Gated to the Claude engine (transcripts are claude-specific) and refused
   * while a turn is running (the swap would race the in-flight executor).
   */
  private async handleResumeCommand(msg: IncomingMessage, arg: string): Promise<void> {
    const { chatId } = msg;
    const session = this.sessionManager.getSession(chatId);
    const activeEngine = session.engine ?? resolveEngineName(this.config);
    if (activeEngine !== 'claude') {
      await this.sender.sendTextNotice(
        chatId,
        '❌ /resume is Claude-only',
        `This chat is on the \`${activeEngine}\` engine. Session resume is only available for the Claude engine.`,
        'red',
      );
      return;
    }

    if (this.getRunningTask(chatId)) {
      await this.sender.sendTextNotice(
        chatId,
        '⏳ Task In Progress',
        'A task is running. Use `/stop` first, then `/resume`.',
        'orange',
      );
      return;
    }

    if (!arg) {
      await this.sender.sendTextNotice(
        chatId,
        '📝 Resume',
        'Usage: `/resume <session-id-prefix>`, or send a bare `/resume` to pick from a list.',
        'blue',
      );
      return;
    }

    const sessions = this.listSessions(chatId);
    if (sessions.length === 0) {
      await this.sender.sendTextNotice(
        chatId,
        'ℹ️ No Previous Sessions',
        'No earlier Claude sessions were found for this chat\'s working directory.',
        'blue',
      );
      return;
    }

    const exact = sessions.find((s) => s.sessionId === arg);
    const matches = exact ? [exact] : sessions.filter((s) => s.sessionId.startsWith(arg));

    if (matches.length === 0) {
      await this.sender.sendTextNotice(
        chatId,
        '❌ No Match',
        `No session id starts with \`${arg}\`. Send a bare \`/resume\` to see the list.`,
        'red',
      );
      return;
    }
    if (matches.length > 1) {
      const ids = matches.slice(0, 8).map((s) => `\`${s.sessionId.slice(0, 8)}\``).join(', ');
      await this.sender.sendTextNotice(
        chatId,
        '⚠️ Ambiguous',
        `\`${arg}\` matches ${matches.length} sessions: ${ids}. Add more characters.`,
        'orange',
      );
      return;
    }

    const target = matches[0];
    await this.applyResume(chatId, target.sessionId);
    await this.sender.sendTextNotice(
      chatId,
      '✅ Session Resumed',
      `Resumed \`${target.sessionId.slice(0, 8)}\`. Your next message continues that conversation.`,
      'green',
    );
  }

  private defaultModelForEngine(engine: EngineName): string | undefined {
    switch (engine) {
      case 'claude':
        return this.config.claude.model;
      case 'deepseek':
        return this.config.deepseek?.model || 'deepseek-flash';
      case 'minimax':
        return this.config.minimax?.model || 'MiniMax-M3';
    }
  }

  private exampleModelsForEngine(engine: EngineName): string {
    switch (engine) {
      case 'claude':
        return '`claude-fable-5`, `claude-opus-5`, `claude-sonnet-5`, `claude-haiku-4-5`';
      case 'deepseek':
        return '`deepseek-flash`, `deepseek-v4-pro`';
      case 'minimax':
        return '`MiniMax-M3`, `MiniMax-M2.5`';
    }
  }

  private authTipForEngine(engine: EngineName): string {
    switch (engine) {
      case 'claude':
        return '_Make sure Claude Code is authenticated (`claude login`)._';
      case 'deepseek':
        return '_Make sure a DeepSeek API key is configured (bots.json `deepseek.apiKey` or env `DEEPSEEK_API_KEY`)._';
      case 'minimax':
        return '_Make sure a MiniMax API key is configured (bots.json `minimax.apiKey` or env `MINIMAX_API_KEY`)._';
    }
  }
}

function isEngineName(value: string): value is EngineName {
  return value === 'claude' || value === 'deepseek' || value === 'minimax';
}
