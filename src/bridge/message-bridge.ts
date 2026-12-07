import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BotConfigBase } from '../config.js';
import type { Logger } from '../utils/logger.js';
import type { BackgroundEvent, IncomingMessage, CardState, PendingQuestion, TeamState, TeamMember, TeamTask } from '../types.js';
import type { DownloadOutcome, IMessageSender } from './message-sender.interface.js';
import type { OutboundLedger } from './outbound-ledger.js';
import { buildQuoteContext } from './quote-context.js';
import type { DocSync } from '../sync/doc-sync.js';
import type {
  Engine,
  Executor,
  ExecutionHandle,
  EngineName,
  TeamEvent,
  ApiContext,
} from '../engines/index.js';
import { resolveClaudeAuthEnv, DEEPSEEK_DEFAULT_MODEL } from '../engines/claude/auth-env.js';
import {
  createEngine,
  resolveEngineName,
  // deepseek runs through the claude runtime — shared auth-env resolver:
  StreamProcessor,
  SessionManager,
} from '../engines/index.js';
import { listClaudeSessions, type SessionSummary } from '../engines/claude/session-lister.js';
import { ExecutorRegistry } from '../engines/claude/executor-registry.js';
import { RateLimiter } from './rate-limiter.js';
import { OutputsManager } from './outputs-manager.js';
import { shouldRemindRestart, markReminded, restartSecondsAgo } from './restart-notice.js';
import { decideRollover, renderHandoffReminder, type HandoffTurn } from './session-rollover.js';
import type { UserSession } from '../engines/claude/session-manager.js';
import { MemoryClient } from '../memory/memory-client.js';
import { AuditLogger } from '../utils/audit-logger.js';
import { CommandHandler } from './command-handler.js';
import { OutputHandler } from './output-handler.js';
import { CostTracker } from '../utils/cost-tracker.js';
import { metrics } from '../utils/metrics.js';
import type { SessionRegistry } from '../session/session-registry.js';
import {
  BATCH_DEBOUNCE_MS,
  IDLE_TIMEOUT_MS,
  IDLE_TIMEOUT_MESSAGE,
  MAX_QUEUE_SIZE,
  MAX_SCHEDULED_QUEUE_SIZE,
  SPONTANEOUS_COALESCE_MS,
  TASK_TIMEOUT_MESSAGE,
} from './bridge-constants.js';
import { isContextOverflowError, isStaleSessionError } from './error-classifiers.js';
import { sendFinalCardWithRetry, sendPlanContent } from './final-delivery.js';
import { isDefaultMediaText, mergeBatchMessages, mergeBatchWithText, mergeSameSenderMessages, type PendingBatch } from './media-batch.js';
import { sendCompletionNotice } from './notification-policy.js';
import { attachmentSavePath } from '../utils/attachment-path.js';
import { SlashPickerController } from './slash-picker-controller.js';
import { extractSpontaneousSnippet, formatSpontaneousCardBody } from './spontaneous-activity.js';
import type { AgentTeamStore } from '../agent-teams/team-store.js';
import { buildLeadModePrompt, isTeamMemberChat, leadRolloverThreshold, memberRolloverThreshold, type LeadRosterMember } from '../agent-teams/lead-mode.js';
import { buildAgentTeamCardSnapshot } from '../agent-teams/card-snapshot.js';

export { isContextOverflowError, isStaleSessionError } from './error-classifiers.js';
export { extractSpontaneousSnippet, formatSpontaneousCardBody } from './spontaneous-activity.js';

/** [design-note N] 提取下载失败原因；成功判定必须用 `=== true`（失败对象是 truthy 的）。 */
function downloadFailReason(res: DownloadOutcome): string {
  return typeof res === 'object' && !res.ok && res.reason ? res.reason : 'unknown error';
}

const TASK_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
const QUESTION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for user to answer
/** How long a new turn waits for an aborting turn to drain (> the executor's 8 s drain cap). */
const TURN_SLOT_WAIT_MS = 10_000;
const TURN_SLOT_POLL_MS = 100;
/** [design-note X] How often a lead bot's running card re-renders the team snapshot. */
const DEFAULT_LEAD_PROGRESS_REFRESH_MS = 8_000;
function leadProgressRefreshMs(): number {
  const v = Number(process.env.LUCKAGENT_LEAD_PROGRESS_REFRESH_MS);
  return Number.isFinite(v) && v >= 20 ? v : DEFAULT_LEAD_PROGRESS_REFRESH_MS;
}
/**
 * Window during which a freshly-resolved between-turn question card is reused
 * (updated in place) for the next sub-question of the same AskUserQuestion
 * call. The PTY backend renders one question tab at a time, so a multi-question
 * call surfaces each sub-question as its own between-turn-question event a few
 * hundred ms apart.
 */
const QUESTION_CARD_REUSE_MS = 30 * 1000;

/**
 * Safety-net cleanup for per-chat between-turn bookkeeping that is normally
 * freed on the `executor-removed` event. A periodic sweep evicts entries
 * older than {@link CHATID_ENTRY_TTL_MS} so that, even if an executor-removed
 * event is ever missed (or a chat only ever uses the legacy non-persistent
 * path), the {@link MessageBridge.recentQuestionCard} map cannot grow without
 * bound over a long-running process.
 */
const CHATID_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // sweep hourly
const CHATID_ENTRY_TTL_MS = 24 * 60 * 60 * 1000; // evict entries unused for 24h

/**
 * Default for the persistent-executor pool when no per-bot `persistentExecutor.enabled`
 * is set. Default: ON (since 2026-05-13). Opt out with
 * `LUCKAGENT_PERSISTENT_EXECUTOR=false` (or `=0`) in the env.
 *
 * Pure / side-effect-free / unit-testable — used by both
 * `MessageBridge.isPersistentExecutorEnabled` and the `/api/executors`
 * route, so the default flip can't drift between the two.
 */
export function resolvePersistentExecutorEnvDefault(envVal: string | undefined): boolean {
  if (envVal === 'false' || envVal === '0') return false;
  return true;
}

interface RunningTask {
  abortController: AbortController;
  startTime: number;
  executionHandle: ExecutionHandle;
  pendingQuestion: PendingQuestion | null;
  /** Index of the question currently being displayed within pendingQuestion.questions */
  currentQuestionIndex: number;
  /** Accumulated answers keyed by question header (for multi-question calls) */
  collectedAnswers: Record<string, string>;
  cardMessageId: string;
  /**
   * Dedicated card for the currently-displayed AskUserQuestion, sent
   * SEPARATELY from {@link cardMessageId}. On Feishu this is a Schema 1.0
   * card because v2 mobile drops button blocks; the main streaming card
   * stays v2 throughout (Feishu refuses to patch v2 → v1). Cleared after
   * the question is answered.
   */
  questionCardMessageId?: string;
  questionTimeoutId?: ReturnType<typeof setTimeout>;
  processor: StreamProcessor;
  rateLimiter: RateLimiter;
  chatId: string;
  /** Live snapshot of the active Agent Team, accumulated from team hooks. */
  teamState?: TeamState;
}

export interface ApiTaskOptions {
  prompt: string;
  chatId: string;
  userId?: string;
  sendCards?: boolean;
  /** Override maxTurns for this task (e.g. 1 for voice mode). */
  maxTurns?: number;
  /** Override model for this task (e.g. faster model for voice calls). */
  model?: string;
  /** Override engine for this API task without changing the chat's IM session default. */
  engine?: EngineName;
  /** Override allowed tools for this task (empty array = no tools). */
  allowedTools?: string[];
  /** Called on every card state update (streaming). `final` is true on the last update. */
  onUpdate?: (state: CardState, messageId: string, final: boolean) => void;
  /** Called when Claude asks a question. Return the answer JSON string. */
  onQuestion?: (question: PendingQuestion) => Promise<string>;
  /** Called with output files after execution completes (before cleanup). */
  onOutputFiles?: (files: import('./outputs-manager.js').OutputFile[]) => void;
  /** Group chat member names — injected into system prompt for inter-bot communication. */
  groupMembers?: string[];
  /** Group ID — used for inter-bot communication chatId pattern. */
  groupId?: string;
  /** Readable task text for the activity log (admin live feed) in place of the raw prompt, e.g. a team member's task subject. */
  activityPrompt?: string;
}

export interface ApiTaskResult {
  success: boolean;
  responseText: string;
  sessionId?: string;
  costUsd?: number;
  durationMs?: number;
  error?: string;
}

/** Why a scheduled task never started (it stayed in the chat queue and was removed). */
export type ScheduledWaitError = 'wait_timeout' | 'queue_full' | 'cancelled';

export interface ScheduledRunResult extends ApiTaskResult {
  /** Set only when the task never started; absent once it actually ran. */
  waitError?: ScheduledWaitError;
  /** Items (queued + running) ahead of this task when it gave up waiting. */
  aheadCount?: number;
}

export interface ScheduledEnqueueOptions {
  /** Scheduler task id — used by cancelScheduledTask to find the queue item. */
  taskId: string;
  /** Give up (waitError 'wait_timeout') if the task has not started within this many ms. */
  maxWaitMs: number;
  /** Fired synchronously the moment the task is admitted and starts executing. */
  onStart?: () => void;
}

/**
 * [design-note W] One slot in a chat's FIFO. User messages and scheduled tasks share a single
 * queue so "whoever arrived first runs first" falls out of insertion order —
 * no timestamp comparison across two queues (Feishu createTime is optional,
 * coalesced messages blur it, and clocks differ).
 */
type QueueItem =
  | { kind: 'message'; msg: IncomingMessage }
  | {
      kind: 'scheduled';
      taskId: string;
      options: ApiTaskOptions;
      enqueuedAt: number;
      timer?: ReturnType<typeof setTimeout>;
      onStart?: () => void;
      resolve: (r: ScheduledRunResult) => void;
    };

type ScheduledQueueItem = Extract<QueueItem, { kind: 'scheduled' }>;

function countQueuedMessages(queue: QueueItem[]): number {
  return queue.filter((i) => i.kind === 'message').length;
}

/** Node clamps setTimeout delays above 2^31-1 ms to 1 ms — cap explicitly. */
const MAX_TIMER_MS = 2_147_483_647;

export interface ActivityEventData {
  type: 'task_started' | 'task_completed' | 'task_failed';
  botName: string;
  chatId: string;
  userId?: string;
  prompt?: string;
  responsePreview?: string;
  costUsd?: number;
  durationMs?: number;
  errorMessage?: string;
  timestamp: number;
}


/**
 * The backend a TURN actually executes on — the single truth source for
 * "who surfaces AskUserQuestion" decisions. PTY exists ONLY inside the
 * persistent pool; every legacy per-turn execution is SDK semantics, and a
 * deepseek pool is forced to SDK regardless of config. Reading raw
 * config.claude.backend at decision sites is what stranded question cards
 * (deepseek bots always; pty machines on legacy-path turns).
 */
export function effectiveTurnBackend(
  usePersistent: boolean,
  engineName: EngineName,
  configBackend: 'pty' | 'sdk',
): 'pty' | 'sdk' {
  if (!usePersistent) return 'sdk';
  // Every compat-endpoint engine (deepseek/minimax/…) is forced to SDK.
  return engineName === 'claude' ? configBackend : 'sdk';
}

export class MessageBridge {
  private engine: Engine;
  private executor: Executor;
  /** Lazy per-engine cache so a session override doesn't pay instantiation cost each turn. */
  private engineCache = new Map<EngineName, { engine: Engine; executor: Executor }>();
  private sessionManager: SessionManager;
  private outputsManager: OutputsManager;
  private audit: AuditLogger;
  private commandHandler: CommandHandler;
  private slashPickers: SlashPickerController;
  private outputHandler: OutputHandler;
  readonly costTracker: CostTracker;
  private sessionRegistry?: SessionRegistry;
  /** Chats admitted into executeQuery / executeApiTask but not yet registered
   *  in runningTasks (the chunked-download phase of >100MB files lives here —
   *  a second file arriving then must QUEUE, not start a colliding turn).
   *  Keyed to a per-call token: a finishing turn drains the queue (processQueue)
   *  BEFORE its own admission is released, so it must only clear its own token,
   *  never the one the next queued turn just set. */
  private admitting = new Map<string, symbol>();
  private runningTasks = new Map<string, RunningTask>(); // keyed by chatId
  // [design-note F] 每个 chat「最近开始的那个任务」的发起人（open_id + chatType）。
  // 在 executeQuery 任务开始时写入 = 任务归属人（与 patch H 注入同源），供「选择卡 @ 提问人」用。
  // ⚠️ 绝不能在 handleMessage 里按【每条消息】写：任务跑的过程中别人插一句（会被排队）就会
  //    覆盖它，导致选择卡 @ 错人。2026-07-20 某客户群实测：甲的任务弹选择卡却 @ 到了乙
  //    （乙在任务进行中插了句话，把「最后发言人」覆盖成了他）。
  private lastTaskRequester = new Map<string, { userId: string; chatType: string }>();
  private messageQueues = new Map<string, QueueItem[]>(); // per-chatId FIFO: user messages + scheduled tasks
  private pendingBatches = new Map<string, PendingBatch>(); // media debounce batches
  /**
   * Stage 2 — persistent executor pool. Lazy-created on first acquire when
   * the PERSISTENT_EXECUTOR env feature flag is on. One pool per bot.
   */
  private persistentRegistry: ExecutorRegistry | null = null;
  /**
   * Stage 3 — track which persistent executors already have a spontaneous-
   * activity subscription, so we don't double-subscribe across acquisitions.
   * Cleared when an executor is removed from the pool.
   */
  private spontaneousSubscribed = new Set<string>();
  /**
   * Stage 3 — accumulator for spontaneous activity per chatId, debounced
   * into a single Feishu card every COALESCE_MS. Built up by the
   * 'spontaneous' event handler, flushed by a timer.
   */
  private spontaneousBuffers = new Map<string, {
    teamState: TeamState;
    snippets: string[];
    timer: ReturnType<typeof setTimeout>;
  }>();
  /**
   * In-flight continuation cards — main-line agent bursts triggered by an
   * SDK `<task-notification>` injection (background bash returns etc.).
   * Tracked separately from {@link runningTasks} so user messages can
   * still queue / be processed normally while a continuation is rendering.
   */
  private continuationTasks = new Map<string, {
    abortController: AbortController;
    /** '' until the card is sent — the entry is registered first so the chat counts as busy at once. */
    cardMessageId: string;
    turnId: string;
    /** Ends the continuation's stream (interrupts the burst) — used by /stop. */
    finish: () => void;
  }>();
  /**
   * AskUserQuestion calls that fired between turns (no activeTurn in the
   * executor at the time of the PreToolUse hook). The bridge displays them
   * as standalone question cards and routes the user's next typed reply
   * back to {@link PersistentClaudeExecutor.resolveQuestion}.
   *
   * Without this, the question text would only appear inside the coalesced
   * "Agent activity" body and the user's reply would be treated as a fresh
   * user turn — which then blocks for 6 minutes on the still-hanging hook.
   *
   * Single in-flight slot per chatId. If a second between-turn question
   * fires while one is still pending, the later one wins and the older card
   * is finalized so the user's next reply cannot answer stale UI.
   */
  private pendingBetweenTurnQuestions = new Map<string, {
    toolUseId: string;
    questions: PendingQuestion['questions'];
    cardMessageId: string;
    currentQuestionIndex: number;
    collectedAnswers: Record<string, string>;
    timeoutId?: ReturnType<typeof setTimeout>;
  }>();
  /**
   * Most recently surfaced/resolved between-turn question card per chat. Lets a
   * multi-question AskUserQuestion reuse one card across its sub-questions
   * instead of spawning a fresh card per tab.
   */
  private recentQuestionCard = new Map<string, { cardMessageId: string; at: number }>();
  /**
   * Chats whose ExitPlanMode plan body we've already shown as a "📋 Plan" card
   * from the approval flow. Keyed by chatId (NOT tool_use id): the screen
   * watcher surfaces the card with a synthesized id before the real
   * ExitPlanMode jsonl record exists, so it can't match the real id the later
   * drainSdkHandledTools → sendPlanContent sees. One ExitPlanMode is in flight
   * per chat, so per-chat keying is unambiguous and suppresses the dup.
   */
  private exitPlanCardsShown = new Set<string>();
  /** Callback for activity lifecycle events (task started/completed/failed). */
  onActivityEvent?: (event: ActivityEventData) => void;
  private agentTeamStore?: AgentTeamStore;
  /**
   * Periodic sweep that evicts stale per-chat between-turn bookkeeping as a
   * safety net behind the event-driven `executor-removed` cleanup. Cleared in
   * {@link destroy}. Unref'd so it never keeps the process alive on its own.
   */
  private chatIdCleanupTimer?: ReturnType<typeof setInterval>;

  constructor(
    private config: BotConfigBase,
    private logger: Logger,
    private sender: IMessageSender,
    // [design-note P] 出站台账（引用回复解析用）；可选，未传时引用解析走 API/降级
    private deps?: { outboundLedger?: OutboundLedger },
  ) {
    this.engine = createEngine(config, logger);
    this.executor = this.engine.createExecutor();
    const defaultEngineName = resolveEngineName(config);
    this.engineCache.set(defaultEngineName, { engine: this.engine, executor: this.executor });
    this.sessionManager = new SessionManager(config.claude.defaultWorkingDirectory, logger, config.name);
    this.outputsManager = new OutputsManager(config.claude.outputsBaseDir, logger);
    this.audit = new AuditLogger(logger);
    this.costTracker = new CostTracker();

    const memoryClient = new MemoryClient(logger);

    this.commandHandler = new CommandHandler(
      config, logger, sender, this.sessionManager, memoryClient, this.audit,
      (chatId) => this.runningTasks.get(chatId),
      (chatId) => this.stopTask(chatId),
      (chatId) => this.clearChatQueue(chatId),
      (chatId, reason) => this.releaseChatExecutor(chatId, reason),
      (chatId) => this.listSessionsForChat(chatId),
      (chatId, sessionId) => this.applyResume(chatId, sessionId),
      (chatId) => this.scheduledQueueCount(chatId),
      (chatId) => this.stopChatTask(chatId),
    );

    this.outputHandler = new OutputHandler(logger, sender, this.outputsManager);
    // [design-note Q] 延迟清理 rm 前先补扫发送(目录名即 chatId)——
    // 后台任务晚落盘的产物不再被 5 分钟定时 rmSync 静默销毁(2026-07-30 事故)。
    this.outputsManager.setSweeper((dir) => this.outputHandler.sweepDir(path.basename(dir), dir));
    this.slashPickers = new SlashPickerController({
      config,
      logger,
      sender,
      sessionManager: this.sessionManager,
      outputsManager: this.outputsManager,
      listSessionsForChat: this.listSessionsForChat.bind(this),
      applyResume: this.applyResume.bind(this),
      finalizeQuestionCard: this.finalizeBetweenTurnQuestionCard.bind(this),
      handleMessage: this.handleMessage.bind(this),
      isBusy: (chatId) => this.runningTasks.has(chatId) || this.continuationTasks.has(chatId),
      prepareSessionForExecution: this.prepareSessionForExecution.bind(this),
      runOneTurn: this.runOneTurn.bind(this),
    });

    // Safety-net sweep for per-chat between-turn bookkeeping. The primary
    // cleanup is event-driven (executor-removed); this only catches entries
    // an event somehow missed, so an hourly sweep is plenty.
    this.chatIdCleanupTimer = setInterval(() => {
      this.sweepStaleChatIdEntries();
    }, CHATID_CLEANUP_INTERVAL_MS);
    this.chatIdCleanupTimer.unref?.();
  }

  /**
   * Evict per-chat between-turn bookkeeping that hasn't been touched within
   * {@link CHATID_ENTRY_TTL_MS}. Only {@link recentQuestionCard} carries a
   * timestamp, so it's the one swept on a TTL; the other structures are freed
   * synchronously by their own completion paths and the `executor-removed`
   * handler. Runs on the {@link chatIdCleanupTimer} interval.
   */
  private sweepStaleChatIdEntries(): void {
    const now = Date.now();
    let evicted = 0;
    for (const [chatId, entry] of this.recentQuestionCard) {
      if (now - entry.at > CHATID_ENTRY_TTL_MS) {
        this.recentQuestionCard.delete(chatId);
        evicted++;
      }
    }
    if (evicted > 0) {
      this.logger.info({ evicted, remaining: this.recentQuestionCard.size }, 'MessageBridge: swept stale chatId entries');
    }
  }

  /** Emit an activity event if a listener is registered. */
  private emitActivity(event: ActivityEventData): void {
    try { this.onActivityEvent?.(event); } catch { /* ignore */ }
  }

  /**
   * Pick the executor for a chat based on its session engine override
   * (set via `/model claude` or `/model deepseek`), falling back to the bot's
   * configured engine. Executors are cached per-engine so repeated turns
   * on the same engine don't re-instantiate the SDK wrapper.
   */
  private executorForEngine(chatId: string, name: EngineName): Executor {
    let entry = this.engineCache.get(name);
    if (!entry) {
      const engine = createEngine(this.config, this.logger, name);
      const executor = engine.createExecutor();
      entry = { engine, executor };
      this.engineCache.set(name, entry);
      this.logger.info({ engine: name, chatId }, 'Instantiated engine on demand for session override');
    }
    return entry.executor;
  }

  /**
   * Session ids and model overrides are engine-specific. If a bot's default
   * engine changes between restarts, discard the old per-chat state before the
   * next execution so another engine does not try to resume it.
   */
  private prepareSessionForExecution(chatId: string) {
    const session = this.sessionManager.getSession(chatId);
    const engineName: EngineName = session.engine ?? resolveEngineName(this.config);

    if (session.sessionId && session.sessionIdEngine && session.sessionIdEngine !== engineName) {
      this.logger.info(
        { chatId, sessionIdEngine: session.sessionIdEngine, engine: engineName },
        'Clearing session id from a different engine',
      );
      this.sessionManager.resetSession(chatId);
    }

    if (session.model && session.modelEngine && session.modelEngine !== engineName) {
      this.logger.info(
        { chatId, modelEngine: session.modelEngine, engine: engineName },
        'Clearing model override from a different engine',
      );
      this.sessionManager.setSessionModel(chatId, undefined);
    }

    return {
      session: this.sessionManager.getSession(chatId),
      engineName,
    };
  }

  private prepareSessionForApiExecution(chatId: string, overrideEngine?: EngineName) {
    if (!overrideEngine) return this.prepareSessionForExecution(chatId);
    const session = this.sessionManager.getSession(chatId);
    const engineName = overrideEngine;

    if (session.sessionId && session.sessionIdEngine && session.sessionIdEngine !== engineName) {
      this.logger.info(
        { chatId, sessionIdEngine: session.sessionIdEngine, engine: engineName },
        'Clearing API session id from a different engine',
      );
      this.sessionManager.resetSession(chatId);
    }

    if (session.model && session.modelEngine && session.modelEngine !== engineName) {
      this.logger.info(
        { chatId, modelEngine: session.modelEngine, engine: engineName },
        'Clearing API model override from a different engine',
      );
      this.sessionManager.setSessionModel(chatId, undefined);
    }

    return {
      session: this.sessionManager.getSession(chatId),
      engineName,
    };
  }

  /** Inject the doc sync service for /sync commands. */
  setDocSync(docSync: DocSync): void {
    this.commandHandler.setDocSync(docSync);
  }

  /** Inject the session registry for cross-platform session sync. */
  setSessionRegistry(registry: SessionRegistry): void {
    this.sessionRegistry = registry;
  }

  /** Inject Luckagent Agent Teams store so cards can show team and run state. */
  setAgentTeamStore(store: AgentTeamStore): void {
    this.agentTeamStore = store;
  }

  /**
   * [design-note X] Lead-mode system-prompt section for this chat, or undefined
   * when the bot has no `leadTeam` or the chat is a team member's own run.
   */
  private leadModePromptFor(chatId: string): string | undefined {
    const lead = this.config.leadTeam;
    if (!lead || isTeamMemberChat(chatId)) return undefined;
    let members: LeadRosterMember[] | undefined;
    try {
      members = this.agentTeamStore?.listAgents(lead.team).map((a) => ({
        name: a.name, engine: a.engine, role: a.role, status: a.status,
      }));
    } catch (err) {
      this.logger.warn({ err, team: lead.team }, 'Lead mode: failed to read team roster');
    }
    return buildLeadModePrompt(lead.team, members);
  }

  /** Surface an Agent Teams between-turn activity card in a user-facing chat. */
  async sendAgentActivityCard(chatId: string, body: string): Promise<void> {
    const card: CardState = this.enrichWithAgentTeams({
      status: 'agent_activity',
      userPrompt: '(agent activity)',
      responseText: body,
      toolCalls: [],
    }, chatId);
    await this.sender.sendCard(chatId, card);
  }

  /** Expose session manager for cross-platform session linking. */
  getSessionManager(): SessionManager {
    return this.sessionManager;
  }

  isBusy(chatId: string): boolean {
    // A continuation burst holds the persistent executor's only turn slot, so
    // a user turn started now would fail with "turn … is in flight". Queue it
    // instead; handleContinuationTurn drains the queue when the burst ends.
    return this.runningTasks.has(chatId) || this.admitting.has(chatId) || this.continuationTasks.has(chatId);
  }

  /** Return info about all currently running tasks (for team status display). */
  getRunningTasksInfo(): Array<{ chatId: string; startTime: number }> {
    return Array.from(this.runningTasks.entries()).map(([chatId, task]) => ({
      chatId,
      startTime: task.startTime,
    }));
  }

  /** Read-only restart gate, including admission, continuations and queued media. */
  getRestartActivity(): { active: number; queued: number } {
    const active = new Set([...this.runningTasks.keys(), ...this.admitting.keys(), ...this.continuationTasks.keys()]);
    for (const executor of this.persistentRegistry?.list() || []) if (executor.hasActiveTurn) active.add(executor.chatId);
    // Only user messages count as "queued": they live in memory and a restart
    // would lose them. Scheduled tasks are persisted as 'waiting' by the
    // scheduler and re-enqueued after restart, so they must not block it.
    const queuedMessages = [...this.messageQueues.values()]
      .reduce((n, q) => n + q.filter((i) => i.kind === 'message').length, 0);
    return { active: active.size, queued: queuedMessages + this.pendingBatches.size };
  }

  /** Number of scheduled tasks waiting in this chat's queue. */
  scheduledQueueCount(chatId: string): number {
    return (this.messageQueues.get(chatId) || []).filter((i) => i.kind === 'scheduled').length;
  }

  /**
   * Run a scheduled task as soon as the chat is idle, in FIFO order with user
   * messages. Resolves with the task's ApiTaskResult once it has run, or with
   * `waitError` set if it never started (timeout / queue full / cancelled).
   *
   * Enqueue + idle check + admission happen synchronously (no await), so a
   * user message arriving in between can neither collide with nor jump it.
   */
  enqueueScheduledTask(options: ApiTaskOptions, opts: ScheduledEnqueueOptions): Promise<ScheduledRunResult> {
    const { chatId } = options;
    return new Promise<ScheduledRunResult>((resolve) => {
      const queue = this.messageQueues.get(chatId) || [];
      if (queue.filter((i) => i.kind === 'scheduled').length >= MAX_SCHEDULED_QUEUE_SIZE) {
        this.logger.warn({ chatId, taskId: opts.taskId, size: queue.length }, 'MessageBridge: scheduled queue full');
        resolve({
          success: false, responseText: '', error: 'Scheduled task queue is full',
          waitError: 'queue_full', aheadCount: queue.length + (this.isBusy(chatId) ? 1 : 0),
        });
        return;
      }
      const item: ScheduledQueueItem = {
        kind: 'scheduled', taskId: opts.taskId, options, enqueuedAt: Date.now(), onStart: opts.onStart, resolve,
      };
      item.timer = setTimeout(() => {
        const q = this.messageQueues.get(chatId);
        const idx = q ? q.indexOf(item) : -1;
        if (idx < 0) return; // already started or removed
        q!.splice(idx, 1);
        if (q!.length === 0) this.messageQueues.delete(chatId);
        this.logger.warn({ chatId, taskId: opts.taskId, waitedMs: Date.now() - item.enqueuedAt }, 'MessageBridge: scheduled task wait timeout');
        resolve({
          success: false, responseText: '', error: 'Timed out waiting for the chat to become idle',
          waitError: 'wait_timeout', aheadCount: idx + (this.isBusy(chatId) ? 1 : 0),
        });
      }, Math.min(Math.max(0, opts.maxWaitMs), MAX_TIMER_MS));
      queue.push(item);
      this.messageQueues.set(chatId, queue);
      if (this.isBusy(chatId)) {
        this.audit.log({ event: 'task_queued', botName: this.config.name, chatId, userId: options.userId || 'scheduler', prompt: options.prompt, meta: { position: queue.length, scheduledTaskId: opts.taskId } });
      }
      this.drainIfIdle(chatId);
    });
  }

  /** Remove a not-yet-started scheduled task from the queue. Returns false if it is not queued. */
  cancelScheduledTask(chatId: string, taskId: string): boolean {
    const q = this.messageQueues.get(chatId);
    if (!q) return false;
    const idx = q.findIndex((i) => i.kind === 'scheduled' && i.taskId === taskId);
    if (idx < 0) return false;
    const item = q[idx] as ScheduledQueueItem;
    q.splice(idx, 1);
    if (q.length === 0) this.messageQueues.delete(chatId);
    if (item.timer) clearTimeout(item.timer);
    item.resolve({ success: false, responseText: '', error: 'Cancelled while waiting', waitError: 'cancelled' });
    return true;
  }

  /** Start the queue head if nothing is running or being admitted for this chat. */
  private drainIfIdle(chatId: string): void {
    if (!this.isBusy(chatId) && (this.messageQueues.get(chatId)?.length ?? 0) > 0) {
      this.processQueue(chatId);
    }
  }

  /** Admit synchronously and run a dequeued scheduled task, settling its promise. */
  private startScheduledItem(item: ScheduledQueueItem): void {
    if (item.timer) clearTimeout(item.timer);
    const release = this.admit(item.options.chatId);
    try {
      item.onStart?.();
    } catch (err) {
      this.logger.warn({ err, taskId: item.taskId }, 'MessageBridge: scheduled onStart threw');
    }
    this.executeApiTaskInner(item.options)
      .then(
        (r) => item.resolve(r),
        (err) => item.resolve({ success: false, responseText: '', error: String(err?.message || err) }),
      )
      .finally(release);
  }

  /** Stop a running task for the given chatId. Returns true if a task was stopped. */
  stopChatTask(chatId: string): boolean {
    if (!this.runningTasks.has(chatId)) {
      const cont = this.continuationTasks.get(chatId);
      if (!cont) return false;
      this.logger.info({ chatId }, 'MessageBridge: /stop aborts the in-flight continuation burst');
      cont.abortController.abort();
      try { cont.finish(); } catch { /* ignore */ }
      return true;
    }
    this.stopTask(chatId);
    return true;
  }

  /**
   * Discard every queued message for a chat without touching the running
   * task. Returns the number of messages discarded. Used by the /stop
   * command so the user's "stop" intent isn't immediately undone by the
   * next queued message taking over via {@link processQueue}.
   *
   * Not called from internal timeout / error paths — those keep the queue
   * intact in case the user wants follow-up to still process.
   */
  clearChatQueue(chatId: string): number {
    const queue = this.messageQueues.get(chatId);
    if (!queue || queue.length === 0) return 0;
    // Scheduled tasks survive /stop and /reset (product decision 2026-11-25):
    // stopping the current turn is not a request to drop a reminder.
    const kept = queue.filter((i) => i.kind === 'scheduled');
    const cleared = queue.length - kept.length;
    if (kept.length > 0) this.messageQueues.set(chatId, kept);
    else this.messageQueues.delete(chatId);
    if (cleared > 0) this.logger.info({ chatId, cleared, keptScheduled: kept.length }, 'MessageBridge: cleared chat queue');
    return cleared;
  }

  private stopTask(chatId: string): void {
    const task = this.runningTasks.get(chatId);
    if (!task) return;
    if (task.questionTimeoutId) clearTimeout(task.questionTimeoutId);
    this.cancelPendingBetweenTurnQuestion(chatId, {
      status: 'error',
      userPrompt: 'Question',
      responseText: '_Task stopped before answer received_',
      toolCalls: [],
      errorMessage: 'Task was stopped',
    });
    // Finalize any in-flight question card so the user doesn't see buttons
    // that go nowhere after the task is gone.
    if (task.questionCardMessageId) {
      const upd = this.sender.updateQuestionCard
        ? this.sender.updateQuestionCard.bind(this.sender)
        : this.sender.updateCard.bind(this.sender);
      void upd(task.questionCardMessageId, {
        status: 'error',
        userPrompt: 'Question',
        responseText: '_Task stopped before answer received_',
        toolCalls: [],
        errorMessage: 'Task was stopped',
      });
      task.questionCardMessageId = undefined;
    }
    task.executionHandle.finish();
    task.abortController.abort();
    // Clear the busy flag immediately so a follow-up after /stop or /reset can
    // start a fresh turn while the old stream winds down. executeQuery's
    // finally block only deletes when the map still points at the same task,
    // so an old task cannot remove a newer one.
    if (this.runningTasks.get(chatId) === task) {
      this.runningTasks.delete(chatId);
      metrics.setGauge('luckagent_active_tasks', this.runningTasks.size);
    }
  }

  /**
   * Whether the persistent-executor code path is enabled for this bot.
   *
   * Default: ON. Each chatId is backed by a long-lived Claude process
   * (managed by {@link ExecutorRegistry}) instead of spawning a fresh
   * process per turn. This is required for Agent Teams teammates,
   * `/goal` multi-turn auto-drive, and `/background` tasks to survive
   * across user messages — features that the user-facing card UI now
   * advertises, so turning the persistent executor off silently breaks
   * what users expect.
   *
   * Per-bot config wins over env, so individual bots can opt out without
   * affecting siblings:
   *   1. config.persistentExecutor.enabled === false → off
   *   2. config.persistentExecutor.enabled === true  → on
   *   3. otherwise: LUCKAGENT_PERSISTENT_EXECUTOR=false (or '0') env → off
   *   4. otherwise: on (the default)
   *
   * Was opt-in originally (until 2026-05-13) while we burned through
   * the team-review P0 blockers; both shipped, telemetry is clean, no
   * reason to keep new users in the worse default any longer.
   */
  private isPersistentExecutorEnabled(): boolean {
    const cfg = this.config.persistentExecutor;
    if (cfg?.enabled === true) return true;
    if (cfg?.enabled === false) return false;
    return resolvePersistentExecutorEnvDefault(process.env.LUCKAGENT_PERSISTENT_EXECUTOR);
  }

  /** Lazy-init the registry for the persistent-executor code path. */
  private getOrCreateRegistry(): ExecutorRegistry {
    if (!this.persistentRegistry) {
      // Per-bot config wins over env. Both are optional; registry uses its
      // own defaults (30 min idle, 20 max concurrent) when neither is set.
      const cfg = this.config.persistentExecutor;
      const idleEnv = Number(process.env.LUCKAGENT_PERSISTENT_EXECUTOR_IDLE_MS);
      const maxEnv = Number(process.env.LUCKAGENT_PERSISTENT_EXECUTOR_MAX_CONCURRENT);
      const idleTimeoutMs = cfg?.idleTimeoutMs
        ?? (Number.isFinite(idleEnv) && idleEnv >= 0 ? idleEnv : undefined);
      const maxConcurrent = cfg?.maxConcurrent
        ?? (Number.isFinite(maxEnv) && maxEnv > 0 ? maxEnv : undefined);
      // Resolve via resolveEngineName (NOT the bare config.engine field) so a
      // machine-wide LUCKAGENT_ENGINE=deepseek default gets the same auth/
      // model/backend treatment as an explicit per-bot engine field.
      const cfgEngine = resolveEngineName(this.config);
      const effectiveCfg = cfgEngine !== 'claude' && this.config.engine !== cfgEngine
        ? { ...this.config, engine: cfgEngine }
        : this.config;
      this.persistentRegistry = new ExecutorRegistry({
        logger: this.logger,
        idleTimeoutMs,
        maxConcurrent,
        defaultAuthEnv: resolveClaudeAuthEnv(effectiveCfg),
        defaultModel: cfgEngine === 'deepseek'
          ? (this.config.deepseek?.model || DEEPSEEK_DEFAULT_MODEL)
          : cfgEngine === 'minimax'
            ? (this.config.minimax?.model || 'MiniMax-M3')
            : this.config.claude.model,
        // Compat-endpoint engines run the SDK backend (PTY needs the claude CLI binary).
        backend: cfgEngine === 'claude' ? this.config.claude.backend : 'sdk',
      });
      // Stage 3 — every newly added executor gets a spontaneous-activity
      // subscription so teammate / goal / background pings between turns
      // surface as Feishu cards.
      this.persistentRegistry.on('executor-added', (chatId: string) => {
        this.attachSpontaneousHandler(chatId);
      });
      this.persistentRegistry.on('executor-removed', (chatId: string) => {
        this.spontaneousSubscribed.delete(chatId);
        // Flush any pending spontaneous buffer so we don't lose accumulated
        // activity when an executor goes away (e.g. idle eviction).
        const buf = this.spontaneousBuffers.get(chatId);
        if (buf) {
          clearTimeout(buf.timer);
          void this.flushSpontaneous(chatId);
        }
        // Abort any in-flight continuation card — its stream is bound to the
        // executor we're tearing down and will never deliver another message.
        // The handleContinuationTurn loop will finalize the card to an error
        // state via its abort-aware fallback.
        const cont = this.continuationTasks.get(chatId);
        if (cont) {
          cont.abortController.abort();
        }
        // Between-turn question whose resolver is now dead — flush the
        // question card to an error state and drop the bookkeeping so the
        // user's next message isn't intercepted as the answer.
        if (this.pendingBetweenTurnQuestions.has(chatId)) {
          this.cancelPendingBetweenTurnQuestion(chatId, {
            status: 'error',
            userPrompt: 'Question',
            responseText: '_Question canceled — agent session ended._',
            toolCalls: [],
          });
        }
        // Drop the remaining per-chat between-turn bookkeeping. These Maps/Set
        // are keyed by chatId but lack their own delete-on-completion path for
        // every code branch (e.g. a superseded ExitPlanMode never reaches the
        // drainSdkHandledTools delete), so they'd otherwise grow without bound
        // as chats churn. The executor going away is the authoritative "this
        // chat's between-turn state is dead" signal — clear it here.
        this.recentQuestionCard.delete(chatId);
        this.exitPlanCardsShown.delete(chatId);
      });
      this.logger.info(
        {
          idleTimeoutMs,
          maxConcurrent,
          bot: this.config.name,
          source: cfg ? 'bot-config' : 'env',
        },
        'MessageBridge: persistent-executor registry initialized',
      );
    }
    return this.persistentRegistry;
  }

  /**
   * Attach event handlers to the chat's persistent executor. Called when a
   * new executor is added to the pool. Idempotent — guarded by
   * spontaneousSubscribed.
   *
   * Wires two channels for between-turn agent output:
   *   - `spontaneous` — teammate / `/goal` / status pings; coalesced into the
   *     "Agent activity between turns" card every 30 s.
   *   - `continuation-turn` — SDK-initiated continuation turn (background
   *     task settled, agent now replying in main-line). Rendered as a fresh
   *     streaming card just like a user-prompted turn.
   */
  private attachSpontaneousHandler(chatId: string): void {
    if (this.spontaneousSubscribed.has(chatId)) return;
    const exec = this.persistentRegistry?.peek(chatId);
    if (!exec) return;
    this.spontaneousSubscribed.add(chatId);
    exec.on('spontaneous', (msg) => {
      this.handleSpontaneousMessage(chatId, msg);
    });
    exec.on('continuation-turn', (handle) => {
      // Fire-and-forget — handleContinuationTurn manages its own lifecycle
      // (card + stream loop + finalize). Errors are logged inside.
      void this.handleContinuationTurn(chatId, handle as ExecutionHandle);
    });
    exec.on('between-turn-question', (payload: {
      toolUseId: string;
      questions: PendingQuestion['questions'];
      planText?: string;
    }) => {
      void this.handleBetweenTurnQuestion(chatId, payload);
    });
    this.logger.debug({ chatId }, 'MessageBridge: attached executor subscriptions');
  }

  /**
   * [design-note F] 新的 AskUserQuestion 选择卡出现时，@【本任务发起人】触发飞书强提醒，
   * 免得用户没看到、5 分钟(QUESTION_TIMEOUT_MS)后被自动超时。仅群聊触发
   * （私聊本就每条 bot 消息都推送，无需 @）。走独立文本消息（Feishu 文本 @ 推送最可靠）。
   * 来源 lastTaskRequester 在 executeQuery 任务开始时写入 = 任务归属人，不是「最后发言人」。
   */
  private async atRequesterForQuestion(chatId: string): Promise<void> {
    const r = this.lastTaskRequester.get(chatId);
    if (!r || r.chatType !== 'group' || !r.userId) return;
    try {
      await this.sender.sendText(
        chatId,
        `<at user_id="${r.userId}"></at> 需要你选择一下 👆（${QUESTION_TIMEOUT_MS / 60000} 分钟内有效，逾时按默认处理）`,
      );
    } catch (err) {
      this.logger.warn({ err, chatId }, '[patch F] failed to @ requester for question card');
    }
  }

  /**
   * Surface a between-turn AskUserQuestion as its own card on the chat.
   * Called from the `between-turn-question` executor event. The user's
   * next typed reply for this chatId is intercepted in
   * {@link handleMessage} and routed back via the executor's
   * {@link PersistentClaudeExecutor.resolveQuestion}.
   *
   * Single in-flight slot per chatId — if one is already pending, the
   * older one is abandoned (its resolver will hang to the SDK's 6-min
   * timeout, then return empty answers). The older card is marked
   * "superseded" so the user sees what happened.
   */
  private async handleBetweenTurnQuestion(
    chatId: string,
    payload: { toolUseId: string; questions: PendingQuestion['questions']; planText?: string },
  ): Promise<void> {
    if (!payload.questions || payload.questions.length === 0) {
      this.logger.warn({ chatId, toolUseId: payload.toolUseId }, 'between-turn question with no parsed questions; skipping card');
      return;
    }

    // ExitPlanMode carries the plan body. Show it as a green "📋 Plan" card
    // BEFORE the approval question so the user can read what they're approving,
    // and mark the tool id so the later jsonl-driven sendPlanContent is skipped
    // (no duplicate). This is the screen-triggered fast path — it fires the
    // moment the menu renders, not when the jsonl finally flushes.
    if (payload.planText && payload.planText.trim()) {
      this.exitPlanCardsShown.add(chatId);
      try {
        await this.sender.sendTextNotice(chatId, '📋 Plan', payload.planText, 'green');
      } catch (err) {
        this.logger.warn({ err, chatId }, 'MessageBridge: failed to send plan card for between-turn ExitPlanMode');
      }
    }
    const existing = this.pendingBetweenTurnQuestions.get(chatId);
    const hadExisting = !!existing;
    if (existing) {
      this.logger.warn(
        { chatId, prevToolUseId: existing.toolUseId, newToolUseId: payload.toolUseId },
        'MessageBridge: between-turn question superseded by newer one',
      );
      void this.finalizeBetweenTurnQuestionCard(existing.cardMessageId, {
        status: 'error',
        userPrompt: 'Question',
        responseText: '_Superseded by a newer question._',
        toolCalls: [],
      });
      this.pendingBetweenTurnQuestions.delete(chatId);
      if (existing.timeoutId) clearTimeout(existing.timeoutId);
    }

    const displayQuestion: PendingQuestion = {
      toolUseId: payload.toolUseId,
      questions: [payload.questions[0]],
    };
    const progress = payload.questions.length > 1 ? ` (1/${payload.questions.length})` : '';

    const card: CardState = {
      status: 'waiting_for_input',
      userPrompt: progress ? `Question${progress}` : 'Question',
      responseText: '',
      toolCalls: [],
      pendingQuestion: displayQuestion,
    };

    const recent = this.recentQuestionCard.get(chatId);
    const canReuse =
      !payload.planText &&
      !hadExisting &&
      !!recent &&
      this.sender.updateQuestionCard != null &&
      Date.now() - recent.at < QUESTION_CARD_REUSE_MS;

    let cardMessageId: string | undefined;
    if (canReuse && recent && this.sender.updateQuestionCard) {
      const update = this.sender.updateQuestionCard.bind(this.sender);
      let ok = false;
      try {
        ok = await update(recent.cardMessageId, card);
      } catch (err) {
        this.logger.warn({ err, chatId }, 'MessageBridge: question-card reuse update failed; sending fresh card');
      }
      if (ok) {
        cardMessageId = recent.cardMessageId;
        this.logger.info(
          { chatId, toolUseId: payload.toolUseId, cardMessageId },
          'MessageBridge: reused question card for next sub-question',
        );
      }
    }

    if (!cardMessageId) {
      const send = this.sender.sendQuestionCard
        ? this.sender.sendQuestionCard.bind(this.sender)
        : this.sender.sendCard.bind(this.sender);
      try {
        cardMessageId = await send(chatId, card);
        if (cardMessageId) void this.atRequesterForQuestion(chatId); // [design-note F] @ 提问人
      } catch (err) {
        this.logger.error({ err, chatId, toolUseId: payload.toolUseId }, 'MessageBridge: failed to send between-turn question card');
        return;
      }
    }
    if (!cardMessageId) {
      this.logger.warn({ chatId, toolUseId: payload.toolUseId }, 'MessageBridge: between-turn question card returned no messageId');
      return;
    }
    this.recentQuestionCard.set(chatId, { cardMessageId, at: Date.now() });

    this.pendingBetweenTurnQuestions.set(chatId, {
      toolUseId: payload.toolUseId,
      questions: payload.questions,
      cardMessageId,
      currentQuestionIndex: 0,
      collectedAnswers: {},
      timeoutId: setTimeout(() => {
        this.autoAnswerBetweenTurnQuestion(chatId);
      }, QUESTION_TIMEOUT_MS),
    });
    this.logger.info(
      { chatId, toolUseId: payload.toolUseId, cardMessageId },
      'MessageBridge: between-turn question card opened',
    );
  }

  /**
   * Update the dedicated question card after the user answers (or after the
   * executor is torn down). Uses updateQuestionCard if the sender supports
   * it, else falls back to updateCard.
   */
  private async finalizeBetweenTurnQuestionCard(
    cardMessageId: string,
    state: CardState,
  ): Promise<void> {
    try {
      const update = this.sender.updateQuestionCard
        ? this.sender.updateQuestionCard.bind(this.sender)
        : this.sender.updateCard.bind(this.sender);
      await update(cardMessageId, state);
    } catch (err) {
      this.logger.warn({ err, cardMessageId }, 'MessageBridge: failed to update between-turn question card');
    }
  }

  private cancelPendingBetweenTurnQuestion(chatId: string, state: CardState): void {
    const pending = this.pendingBetweenTurnQuestions.get(chatId);
    if (!pending) return;
    this.pendingBetweenTurnQuestions.delete(chatId);
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    void this.finalizeBetweenTurnQuestionCard(pending.cardMessageId, state);
  }

  private parseQuestionAnswer(
    text: string,
    question: PendingQuestion['questions'][number],
  ): string {
    const trimmed = text.trim();
    if (!question.multiSelect) {
      const num = parseInt(trimmed, 10);
      if (Number.isFinite(num) && num >= 1 && num <= question.options.length) {
        return question.options[num - 1].label;
      }
      return trimmed;
    }

    const selected = trimmed
      .split(/[,\s，、]+/)
      .map((part) => parseInt(part, 10))
      .filter((num) => Number.isFinite(num) && num >= 1 && num <= question.options.length)
      .map((num) => question.options[num - 1].label);
    return selected.length > 0 ? Array.from(new Set(selected)).join(', ') : trimmed;
  }

  private autoAnswerBetweenTurnQuestion(chatId: string): void {
    const pending = this.pendingBetweenTurnQuestions.get(chatId);
    if (!pending) return;

    this.logger.warn({ chatId, toolUseId: pending.toolUseId }, 'between-turn question timeout, auto-answering remaining questions');
    this.pendingBetweenTurnQuestions.delete(chatId);
    if (pending.timeoutId) clearTimeout(pending.timeoutId);

    for (let i = pending.currentQuestionIndex; i < pending.questions.length; i++) {
      const question = pending.questions[i];
      if (!pending.collectedAnswers[question.question]) {
        pending.collectedAnswers[question.question] = '用户未及时回复，请自行判断继续';
      }
    }

    const executor = this.persistentRegistry?.peek(chatId);
    if (executor) {
      try {
        executor.resolveQuestion(pending.toolUseId, pending.collectedAnswers);
      } catch (err) {
        this.logger.error({ err, chatId, toolUseId: pending.toolUseId }, 'MessageBridge: timeout resolveQuestion threw');
      }
    }

    void this.finalizeBetweenTurnQuestionCard(pending.cardMessageId, {
      status: 'error',
      userPrompt: 'Question',
      responseText: '_用户未及时回复，已自动跳过_',
      toolCalls: [],
      errorMessage: 'Timed out waiting for answer',
    });
  }

  /**
   * Treat the user's typed reply as the answer to a pending between-turn
   * question. Routes through {@link PersistentClaudeExecutor.resolveQuestion}
   * so the AskUserQuestion PreToolUse hook unblocks and the SDK proceeds.
   * Returns true if the message was consumed as an answer (caller should
   * NOT continue to executeQuery).
   */
  private async tryHandleBetweenTurnQuestionReply(msg: IncomingMessage): Promise<boolean> {
    const { chatId, text, imageKey } = msg;
    const pending = this.pendingBetweenTurnQuestions.get(chatId);
    if (!pending) return false;

    // Image-only reply isn't a valid answer; nudge the user.
    if (imageKey && !text.trim()) {
      await this.sender.sendText(chatId, '请用文字回复问题卡片中的选项编号或自定义答案。');
      return true;
    }

    const trimmed = text.trim();
    const currentQ = pending.questions[pending.currentQuestionIndex];
    if (!currentQ) return true;
    const answerText = this.parseQuestionAnswer(trimmed, currentQ);

    // Key by `question` text (NOT header) — required by the SDK's
    // AskUserQuestionOutput schema. See handleAnswer for the long-form
    // comment on the same gotcha.
    pending.collectedAnswers[currentQ.question] = answerText;

    if (pending.currentQuestionIndex + 1 < pending.questions.length) {
      pending.currentQuestionIndex++;
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.timeoutId = setTimeout(() => {
        this.autoAnswerBetweenTurnQuestion(chatId);
      }, QUESTION_TIMEOUT_MS);

      const nextQ = pending.questions[pending.currentQuestionIndex];
      const displayQuestion: PendingQuestion = {
        toolUseId: pending.toolUseId,
        questions: [nextQ],
      };
      const progress = ` (${pending.currentQuestionIndex + 1}/${pending.questions.length})`;
      await this.finalizeBetweenTurnQuestionCard(pending.cardMessageId, {
        status: 'waiting_for_input',
        userPrompt: `Question${progress}`,
        responseText: `> **Reply:** ${answerText}`,
        toolCalls: [],
        pendingQuestion: displayQuestion,
      });
      return true;
    }

    const executor = this.persistentRegistry?.peek(chatId);
    if (!executor) {
      this.logger.warn(
        { chatId, toolUseId: pending.toolUseId },
        'MessageBridge: between-turn answer arrived but executor is gone; dropping',
      );
      this.pendingBetweenTurnQuestions.delete(chatId);
      await this.finalizeBetweenTurnQuestionCard(pending.cardMessageId, {
        status: 'error',
        userPrompt: 'Question',
        responseText: '_Question canceled — agent session ended._',
        toolCalls: [],
      });
      return true;
    }

    this.pendingBetweenTurnQuestions.delete(chatId);
    if (pending.timeoutId) clearTimeout(pending.timeoutId);
    try {
      executor.resolveQuestion(pending.toolUseId, pending.collectedAnswers);
    } catch (err) {
      this.logger.error({ err, chatId, toolUseId: pending.toolUseId }, 'MessageBridge: resolveQuestion threw');
    }
    this.logger.info(
      { chatId, toolUseId: pending.toolUseId, answer: answerText },
      'MessageBridge: resolved between-turn question',
    );

    await this.finalizeBetweenTurnQuestionCard(pending.cardMessageId, {
      status: 'complete',
      userPrompt: 'Question',
      responseText: `> **Reply:** ${Object.values(pending.collectedAnswers).join(', ')}`,
      toolCalls: [],
    });
    this.recentQuestionCard.set(chatId, { cardMessageId: pending.cardMessageId, at: Date.now() });
    return true;
  }

  /**
   * Buffer a spontaneous message and (re)arm the coalesce timer. We extract
   * just the human-readable bits — assistant text and tool_use intent —
   * skipping noisy stream events.
   *
   * `result`-type messages are intentionally NOT snippeted: the SDK's
   * `result.result` field is almost always a verbatim echo of the previous
   * assistant text block, so emitting it would mean every spontaneous burst
   * shows the same content twice in the card (once with no prefix from the
   * assistant message, once with a 🤖 prefix from the result). Skipping
   * result here removes that duplication.
   */
  private handleSpontaneousMessage(chatId: string, msg: unknown): void {
    const snippet = extractSpontaneousSnippet(msg);
    // Tool/system events without text aren't worth a card.
    if (!snippet) return;

    let buf = this.spontaneousBuffers.get(chatId);
    if (!buf) {
      buf = {
        teamState: { teammates: [], tasks: [] },
        snippets: [],
        timer: setTimeout(() => {
          void this.flushSpontaneous(chatId);
        }, SPONTANEOUS_COALESCE_MS),
      };
      this.spontaneousBuffers.set(chatId, buf);
    }
    buf.snippets.push(snippet);
    // Cap to prevent runaway growth in a single window
    if (buf.snippets.length > 25) buf.snippets.splice(0, buf.snippets.length - 25);
  }

  /**
   * Flush any accumulated spontaneous activity for chatId as a single
   * "agent activity" Feishu card. No-op if buffer is empty or there's
   * an active user turn (we'd rather merge into the live card than spam).
   *
   * Uses the `agent_activity` status, which renders a blue header with
   * an "Agent activity" title — that's the entire visual signal that
   * this is a between-turn burst, not a normal "complete" reply.
   * Earlier versions used `status: 'complete'` (green) plus an italic
   * body caption, but users found the caption ugly and the green color
   * indistinguishable from a regular turn.
   */
  private async flushSpontaneous(chatId: string): Promise<void> {
    const buf = this.spontaneousBuffers.get(chatId);
    if (!buf) return;
    this.spontaneousBuffers.delete(chatId);
    clearTimeout(buf.timer);

    // If a user turn just started, drop the spontaneous batch — its content
    // is about to land in the live card anyway.
    if (this.runningTasks.has(chatId)) {
      this.logger.debug({ chatId, snippetCount: buf.snippets.length }, 'MessageBridge: drop spontaneous (active turn)');
      return;
    }

    // [design-note Q] spontaneous 活动常伴随后台任务(如慢速生图)把产物 cp 进
    // 发送目录 —— 而本路径原本从不发送文件,产物静躺目录直到被清空/rmSync 销毁
    // (2026-07-30 生产事故:四批后台生成图静默丢失的主因)。卡片后补扫一遍,
    // 落盘即发;纯 tool burst(无可展示片段)同样要扫 —— cp 恰恰就是纯 tool 活动。
    const sweepOutputs = async () => {
      try {
        await this.outputHandler.sweepDir(chatId, this.outputsManager.dirFor(chatId));
      } catch (err) {
        this.logger.warn({ err, chatId }, 'MessageBridge: spontaneous outputs sweep failed');
      }
    };

    // Nothing user-meaningful to surface — buffer might exist because a
    // teammate ping landed but extractSpontaneousSnippet filtered all of
    // its blocks (e.g. tool-only burst). Silently skip the card.
    if (buf.snippets.length === 0) {
      this.logger.debug({ chatId }, 'MessageBridge: drop spontaneous (no text snippets)');
      await sweepOutputs(); // [design-note Q]
      return;
    }

    const responseText = formatSpontaneousCardBody(buf.snippets);

    const card: CardState = {
      status: 'agent_activity',
      userPrompt: '(agent activity)',
      responseText,
      toolCalls: [],
      teamState: buf.teamState,
    };
    try {
      await this.sender.sendCard(chatId, card);
      this.logger.info({ chatId, snippetCount: buf.snippets.length }, 'MessageBridge: sent spontaneous card');
    } catch (err) {
      this.logger.warn({ err, chatId }, 'MessageBridge: failed to send spontaneous card');
    }
    await sweepOutputs(); // [design-note Q] 卡片先行,产物紧随
  }

  /**
   * Render an SDK-initiated continuation turn as a fresh streaming card —
   * the same blue → green lifecycle a user-prompted turn produces, NOT the
   * coalesced "agent activity" card.
   *
   * Trigger: a `run_in_background` Bash command (or other deferred tool)
   * settled, causing the SDK to inject a `<task-notification>` user message;
   * the persistent executor's consumeLoop classified that burst as
   * `continuation` and emitted this handle. Semantically the burst is the
   * main agent continuing its work, so it should look like a normal reply.
   *
   * Lifecycle:
   *   - send initial thinking card
   *   - stream the handle, updating the card on each delta via RateLimiter
   *   - finalize via sendFinalCard once a `result` arrives (or the executor
   *     is torn down — abort flips the card to error)
   *
   * Concurrency:
   *   - tracked in {@link continuationTasks} (NOT {@link runningTasks}), so
   *     a user message arriving mid-continuation still queues / runs via
   *     the normal executeQuery path — the two render side-by-side as
   *     separate cards.
   *   - at most one continuation card per chatId at a time; if one is
   *     already in flight, the second arrival is logged and dropped (the
   *     SDK opens one continuation turn per task-notification burst, so
   *     overlap is unusual but possible if two background tasks settle
   *     simultaneously — we accept dropping the second card's chrome since
   *     the active card's stream still receives that burst's messages).
   */
  private async handleContinuationTurn(chatId: string, handle: ExecutionHandle): Promise<void> {
    if (this.continuationTasks.has(chatId)) {
      // Rare but possible — log and drain silently so the SDK turn still
      // terminates. The visible signal is already on the in-flight card.
      this.logger.warn({ chatId }, 'MessageBridge: continuation turn already in flight — draining new handle');
      try {
        for await (const _msg of handle.stream) {
          // drop
        }
      } catch (err) {
        this.logger.debug({ err, chatId }, 'MessageBridge: drained extra continuation handle');
      }
      return;
    }

    const displayPrompt = '(agent continuation: background task return)';
    const processor = new StreamProcessor(displayPrompt);
    const rateLimiter = new RateLimiter(1500);
    const abortController = new AbortController();
    const session = this.sessionManager.getSession(chatId);
    const activeGoal = session.activeGoal;

    const initialState: CardState = {
      status: 'thinking',
      userPrompt: displayPrompt,
      responseText: '',
      toolCalls: [],
      goalCondition: activeGoal,
    };

    // Register before the first await: the executor's turn slot is already
    // taken, so a user message arriving now must queue, not start a turn.
    const entry = {
      abortController,
      cardMessageId: '',
      turnId: (handle as unknown as { turnId?: string }).turnId ?? 'continuation',
      finish: () => handle.finish(),
    };
    this.continuationTasks.set(chatId, entry);
    const releaseSlot = () => {
      if (this.continuationTasks.get(chatId) === entry) this.continuationTasks.delete(chatId);
      if (!this.isBusy(chatId)) this.processQueue(chatId);
    };

    let messageId: string | undefined;
    try {
      messageId = await this.sender.sendCard(chatId, initialState);
    } catch (err) {
      this.logger.warn({ err, chatId }, 'MessageBridge: continuation initial card threw');
    }
    if (!messageId) {
      this.logger.warn({ chatId }, 'MessageBridge: failed to send continuation initial card');
      // Drain stream so the SDK turn still completes cleanly
      try { for await (const _msg of handle.stream) { /* drop */ } } catch { /* ignore */ }
      try { handle.finish(); } catch { /* ignore */ }
      releaseSlot();
      return;
    }
    entry.cardMessageId = messageId;
    this.logger.info({ chatId, messageId }, 'MessageBridge: continuation card opened');

    let lastState: CardState = initialState;
    // [design-note Q] 清空前先补扫:残留 = 漏发文件(发过即删),先发出去再清
    await this.outputHandler.sweepDir(chatId, this.outputsManager.dirFor(chatId));
    const outputsDir = this.outputsManager.prepareDir(chatId);
    // Set of pending AskUserQuestion toolUseIds we've already surfaced on
    // this stream — prevents re-sending the question card on every delta
    // while the same question is still waiting for an answer.
    const surfacedQuestionIds = new Set<string>();

    try {
      for await (const message of handle.stream) {
        if (abortController.signal.aborted) break;
        const state = processor.processMessage(message);
        if (activeGoal) state.goalCondition = activeGoal;
        lastState = state;

        // AskUserQuestion during a continuation turn: route through the
        // same standalone-question-card path used between turns. The
        // continuation stream stays open (the SDK hook is awaiting
        // resolveQuestion) — we just surface the question on its own card
        // and replace the in-card response with a pointer note. When the
        // user replies, handleMessage routes the answer via
        // tryHandleBetweenTurnQuestionReply → executor.resolveQuestion,
        // which unblocks the hook and the continuation stream continues.
        if (state.status === 'waiting_for_input' && state.pendingQuestion) {
          const q = state.pendingQuestion;
          // PTY backend: AskUserQuestion blocks before flushing its jsonl
          // record, so it's surfaced from the SCREEN by the executor's
          // interactive-tool watcher the moment the menu renders. The record
          // only reaches THIS stream AFTER the user already answered (the
          // flush), so surfacing here would be a post-answer duplicate card.
          // Skip it (the synthetic-id watcher path owns AUQ on PTY).
          if (effectiveTurnBackend(true, resolveEngineName(this.config), this.config.claude.backend) !== 'pty' && !surfacedQuestionIds.has(q.toolUseId)) {
            surfacedQuestionIds.add(q.toolUseId);
            await rateLimiter.flush();
            // Main card pointer note, mirroring runOneTurn's runtime hint.
            const hint = '_Waiting for your answer to the question card below…_';
            const hintedState: CardState = {
              ...state,
              pendingQuestion: undefined,
              responseText: state.responseText
                ? state.responseText + '\n\n' + hint
                : hint,
            };
            try {
              await this.sender.updateCard(messageId, hintedState);
            } catch (err) {
              this.logger.warn({ err, chatId }, 'MessageBridge: continuation hint update failed');
            }
            // Surface the question on its own card via the shared between-
            // turn pipeline. Re-uses pendingBetweenTurnQuestions bookkeeping
            // so handleMessage's reply-interception path Just Works.
            await this.handleBetweenTurnQuestion(chatId, {
              toolUseId: q.toolUseId,
              questions: q.questions,
            });
          }
          continue;
        }

        if (state.status === 'complete' || state.status === 'error') break;
        rateLimiter.schedule(() => {
          if (!abortController.signal.aborted) {
            this.sender.updateCard(messageId, this.enrichWithAgentTeams(state, chatId));
          }
        });
      }
      await rateLimiter.cancelAndWait();

      if (lastState.status !== 'complete' && lastState.status !== 'error') {
        if (abortController.signal.aborted) {
          lastState = { ...lastState, status: 'error', errorMessage: 'Continuation interrupted (executor released)' };
        } else if (lastState.responseText) {
          lastState = { ...lastState, status: 'complete' };
        } else {
          lastState = { ...lastState, status: 'error', errorMessage: 'Continuation ended unexpectedly' };
        }
      }

      await this.sendFinalCard(messageId, lastState, chatId);
      // Intentionally NO sendCompletionNotice here. Continuation turns are
      // between-turn agent activity the user didn't initiate — the card
      // itself (blue → green lifecycle, complete with timestamps in the
      // footer) is enough signal. A separate "✅ Done" push for every
      // background-task return would be noise; the user only opted into
      // pushes for the work they explicitly asked for.
      // Output files still get sent — agent may have produced artifacts
      // in the bash background task whose summary triggered this.
      await this.outputHandler.sendOutputFiles(chatId, outputsDir, processor, lastState);
    } catch (err: any) {
      this.logger.error({ err, chatId }, 'MessageBridge: continuation stream errored');
      const errorState: CardState = {
        ...lastState,
        status: 'error',
        errorMessage: err?.message || 'Continuation failed',
      };
      try { await rateLimiter.cancelAndWait(); } catch { /* ignore */ }
      try { await this.sendFinalCard(messageId, errorState, chatId); } catch { /* ignore */ }
    } finally {
      try { handle.finish(); } catch { /* ignore */ }
      try { this.outputsManager.cleanup(outputsDir); } catch { /* ignore */ }
      releaseSlot();
    }
  }

  /**
   * Get the registry if persistent mode is enabled AND the registry has
   * already been created. Used for read-only inspection (e.g. observability).
   */
  getPersistentRegistry(): ExecutorRegistry | null {
    return this.persistentRegistry;
  }

  /**
   * Shut down all persistent executors. Called on bot shutdown so the
   * underlying Claude processes (and any teammates) terminate cleanly.
   */
  async shutdownPersistentExecutors(reason: string = 'bot-shutdown'): Promise<void> {
    if (this.persistentRegistry) {
      await this.persistentRegistry.shutdownAll(reason);
    }
  }

  /**
   * Stage 3b — release a single chat's persistent executor (graceful
   * shutdown + remove from pool). Used by /reset to discard any teammates
   * / background tasks tied to the old session before starting fresh.
   * No-op if persistent mode is off or chat has no executor.
   */
  async releaseChatExecutor(chatId: string, reason: string = 'reset'): Promise<void> {
    if (!this.persistentRegistry) return;
    await this.persistentRegistry.release(chatId, reason);
  }

  /**
   * List the recent Claude sessions for a chat's working directory, newest
   * first. Read-only — does not touch session state. Used by the `/resume`
   * picker and the direct `/resume <id>` form.
   */
  listSessionsForChat(chatId: string): SessionSummary[] {
    const session = this.sessionManager.getSession(chatId);
    return listClaudeSessions({
      workingDirectory: session.workingDirectory,
      currentSessionId: session.sessionId,
    });
  }

  /**
   * Switch a chat into a previous Claude session. Single source of truth for
   * the `/resume` swap (both the picker and the direct form route here):
   *   1. point the chat's sessionId at the chosen transcript,
   *   2. zero the cumulative usage counters (they belonged to the old session),
   *   3. release the persistent executor so the next turn re-acquires with
   *      `claude --resume <sessionId>` (see runOneTurn:1318).
   * The actual `--resume` happens lazily on the user's next message.
   */
  async applyResume(chatId: string, sessionId: string): Promise<void> {
    this.sessionManager.setSessionId(chatId, sessionId, 'claude');
    this.sessionManager.resetUsage(chatId);
    try {
      await this.releaseChatExecutor(chatId, 'resume-command');
    } catch (err) {
      this.logger.warn({ err, chatId }, 'applyResume: failed to release persistent executor');
    }
    this.logger.info({ chatId, sessionId: sessionId.slice(0, 8) }, 'MessageBridge: resumed session');
  }

  /**
   * Start one Claude turn for a chat, honouring the persistent-executor flag.
   *
   * This is the **single chokepoint** for spawning a turn — initial-turn paths
   * AND every retry path (stale-session / context-overflow / catch) must call
   * this method. Previously, the 5 retry sites bypassed
   * {@link getOrCreateRegistry} and went straight to the chat executor
   * even in persistent mode. The result: the persistent process kept running
   * with its stale resume-sessionId mapping while the user's new turn happened
   * in a separate one-off subprocess. Teammates / /goal / /background that
   * were the whole point of Stage 4 quietly disappeared mid-conversation.
   *
   * Per-turn options that the persistent executor cannot rebind (`maxTurns`,
   * `allowedTools`) automatically fall back to the legacy spawn path here so
   * callers don't have to think about it.
   *
   * When `freshSession: true`, in persistent mode we explicitly release the
   * current executor first — its `start()` was bound to the now-stale
   * sessionId, so `acquire()` would otherwise hand back the same broken
   * instance.
   */
  /**
   * Mirror /goal state locally so cards can show a persistent badge across
   * turns (the actual goal mechanism runs inside Claude Code).
   */
  private mirrorGoalCommand(chatId: string, text: string): void {
    const trimmed = text.trim();
    if (!/^\/goal(\s|$)/i.test(trimmed)) return;
    const rest = trimmed.replace(/^\/goal\s*/i, '').trim();
    if (!rest) return;
    const lowered = rest.toLowerCase();
    if (['clear', 'stop', 'off', 'reset', 'none', 'cancel'].includes(lowered)) {
      this.sessionManager.setGoal(chatId, undefined);
      return;
    }
    this.sessionManager.setGoal(chatId, rest);
  }


  /**
   * Single source of truth for HOW a turn will execute: whether it rides the
   * persistent pool, and which backend that implies. PTY exists only inside
   * the persistent pool (deepseek pools are forced to SDK); every legacy
   * per-turn execution is SDK semantics. Question-card decisions MUST consume
   * this — reading raw config.claude.backend stranded AskUserQuestion cards
   * (deepseek bots on every turn; pty machines on legacy-path turns).
   */
  private resolveTurnExecution(
    engineName: EngineName,
    opts: { maxTurns?: number; allowedTools?: string[] },
  ): { usePersistent: boolean; backend: 'pty' | 'sdk' } {
    const usePersistent =
      this.isPersistentExecutorEnabled() &&
      (engineName === 'claude' || engineName === 'deepseek' || engineName === 'minimax') &&
      engineName === resolveEngineName(this.config) &&
      opts.maxTurns === undefined &&
      opts.allowedTools === undefined;
    return {
      usePersistent,
      backend: effectiveTurnBackend(usePersistent, resolveEngineName(this.config), this.config.claude.backend),
    };
  }

  private async runOneTurn(
    chatId: string,
    engineName: EngineName,
    opts: {
      prompt: string;
      cwd: string;
      abortController: AbortController;
      outputsDir: string;
      apiContext?: ApiContext;
      model?: string;
      onTeamEvent?: (event: TeamEvent) => void;
      maxTurns?: number;
      allowedTools?: string[];
      freshSession?: boolean;
    },
  ): Promise<ExecutionHandle> {
    const session = this.sessionManager.getSession(chatId);
    // Persistent only applies to Claude. Options that need per-turn binding
    // (maxTurns / allowedTools) aren't plumbed through the persistent path yet,
    // so fall back to legacy spawn when they're present — matches the gating
    // that {@link executeApiTask} previously did inline.
    // The persistent registry carries ONE fixed authEnv/model per bot, so it
    // only serves the bot's config-level engine; a session override
    // (/model deepseek on a claude bot, or vice versa) falls back to the
    // per-turn engine path where deriveDeepseekConfig handles auth correctly.
    const { usePersistent } = this.resolveTurnExecution(engineName, opts);

    if (usePersistent) {
      if (opts.freshSession) {
        try {
          await this.releaseChatExecutor(chatId, 'retry-fresh-session');
        } catch (err) {
          this.logger.warn({ err, chatId }, 'runOneTurn: failed to release persistent executor before retry');
        }
      }
      const exec = await this.getOrCreateRegistry().acquire(chatId, {
        cwd: opts.cwd,
        resumeSessionId: opts.freshSession ? undefined : session.sessionId,
        onTeamEvent: opts.onTeamEvent,
        model: opts.model,
        apiContext: opts.apiContext,
        outputsDir: opts.outputsDir,
      });
      // A just-aborted turn (/stop, /reset, timeout) drains asynchronously and
      // keeps activeTurn set until it does — nextTurn() would throw "turn … is
      // in flight". The executor force-clears a stuck drain after
      // abortDrainTimeoutMs (8 s), so wait a bounded bit longer than that.
      const deadline = Date.now() + TURN_SLOT_WAIT_MS;
      while (exec.hasActiveTurn() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, TURN_SLOT_POLL_MS));
      }
      // TurnHandle is structurally compatible with ExecutionHandle (stream,
      // sendAnswer, resolveQuestion, finish) — see persistent-executor.ts.
      return exec.nextTurn(opts.prompt) as unknown as ExecutionHandle;
    }

    return this.executorForEngine(chatId, engineName).startExecution({
      prompt: opts.prompt,
      cwd: opts.cwd,
      sessionId: opts.freshSession ? undefined : session.sessionId,
      abortController: opts.abortController,
      outputsDir: opts.outputsDir,
      apiContext: opts.apiContext,
      model: opts.model,
      onTeamEvent: opts.onTeamEvent,
      maxTurns: opts.maxTurns,
      allowedTools: opts.allowedTools,
    });
  }

  /**
   * Apply a single Agent Teams hook event to the running task's team state,
   * creating it on first event. Returns true if the snapshot changed (so the
   * caller can schedule a card re-render).
   */
  private applyTeamEvent(task: RunningTask, event: TeamEvent): boolean {
    if (!task.teamState) {
      task.teamState = { teammates: [], tasks: [] };
    }
    const state = task.teamState;
    const teamName = (event as { teamName?: string }).teamName;
    if (teamName && !state.name) state.name = teamName;

    const upsertMember = (name: string, status: TeamMember['status'], lastSubject?: string) => {
      const existing = state.teammates.find(m => m.name === name);
      if (existing) {
        existing.status = status;
        if (lastSubject) existing.lastSubject = lastSubject;
      } else {
        state.teammates.push({ name, status, lastSubject });
      }
    };

    const upsertTask = (taskId: string, patch: Partial<TeamTask>) => {
      const existing = state.tasks.find(t => t.taskId === taskId);
      if (existing) {
        Object.assign(existing, patch);
      } else {
        state.tasks.push({
          taskId,
          subject: patch.subject ?? '(untitled)',
          status: patch.status ?? 'in_progress',
          teammate: patch.teammate,
        });
      }
    };

    if (event.kind === 'task_created') {
      upsertTask(event.taskId, {
        subject: event.subject,
        status: 'in_progress',
        teammate: event.teammate,
      });
      if (event.teammate) upsertMember(event.teammate, 'working', event.subject);
    } else if (event.kind === 'task_completed') {
      upsertTask(event.taskId, {
        subject: event.subject,
        status: 'completed',
        teammate: event.teammate,
      });
      // Don't flip teammate to idle here — the TeammateIdle hook is the
      // authoritative signal; teammates may pick up the next task immediately.
    } else if (event.kind === 'teammate_idle') {
      upsertMember(event.teammate, 'idle');
    }
    return true;
  }

  private enrichWithAgentTeams(state: CardState, chatId?: string): CardState {
    if (!this.agentTeamStore) return state;
    let team = chatId ? this.agentTeamStore.findTeamForChat(chatId) : undefined;
    // [design-note X] A lead bot's user chats show its team while there is
    // work in flight, without needing `teams bind --display` per chat.
    let leadFallback = false;
    if (!team && chatId && this.config.leadTeam && !isTeamMemberChat(chatId)) {
      const leadTeam = this.agentTeamStore.getTeam(this.config.leadTeam.team);
      if (leadTeam?.status === 'active') {
        team = leadTeam;
        leadFallback = true;
      }
    }
    if (!team) return state;
    const snapshot = this.agentTeamStore.status(team.name);
    if (!snapshot) return state;
    const mapped = buildAgentTeamCardSnapshot(snapshot);
    if (leadFallback && !mapped.teamState?.tasks?.length && !mapped.backgroundEvents?.length) return state;
    return {
      ...state,
      teamState: hasTeamState(state.teamState) ? state.teamState : mapped.teamState,
      backgroundEvents: mergeBackgroundEvents(state.backgroundEvents, mapped.backgroundEvents),
    };
  }

  /**
   * Mirror Claude /goal state into our SessionManager so the Feishu card
   * can display a persistent "🎯 Goal" badge across turns. The actual goal
   * mechanism (multi-turn loop with fast-model evaluator) runs inside Claude
   * Code via a session-scoped Stop hook — we only mirror the condition text.
   *
   * Recognized inputs:
   *   /goal                            → status query (no mutation)
   *   /goal <condition>                → set goal
   *   /goal clear|stop|off|reset|none|cancel
   *                                    → clear goal (per Claude docs aliases)
   */
  private processQueue(chatId: string): void {
    const queue = this.messageQueues.get(chatId);
    if (!queue || queue.length === 0) {
      this.messageQueues.delete(chatId);
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) {
      this.messageQueues.delete(chatId);
    }
    if (next.kind === 'scheduled') {
      this.startScheduledItem(next);
      return;
    }
    this.executeQuery(next.msg).catch((err) => {
      this.logger.error({ err, chatId }, 'Error processing queued message');
      if (!/abort/i.test(String(err?.message))) {
        this.sender.sendTextNotice(chatId, '❌ 排队消息处理失败', `${String(err?.message || err).slice(0, 300)}\n\n请把该消息重发一次。`, 'red').catch(() => {});
      }
    });
  }

  /**
   * Handle a user click on an interactive card button (currently only used for
   * AskUserQuestion answer buttons). The click is converted into the same
   * synthetic reply that a numeric text-reply would produce, then handed to
   * handleAnswer so both paths go through the exact same flow.
   */
  async handleCardAction(event: {
    chatId: string;
    userId: string;
    messageId: string;
    value: Record<string, unknown>;
  }): Promise<void> {
    const { chatId, userId, messageId, value } = event;
    const task = this.runningTasks.get(chatId);
    if (!task || !task.pendingQuestion) {
      this.logger.debug({ chatId, userId }, 'Card action but no pending question — ignoring');
      return;
    }
    if (value.action !== 'answer_question') {
      this.logger.debug({ chatId, action: value.action }, 'Unknown card action — ignoring');
      return;
    }
    if (value.toolUseId !== task.pendingQuestion.toolUseId) {
      this.logger.warn(
        { chatId, expected: task.pendingQuestion.toolUseId, got: value.toolUseId },
        'Card action targets a stale question — ignoring',
      );
      return;
    }
    const optionIndex =
      typeof value.optionIndex === 'number' ? value.optionIndex : -1;
    const currentQ = task.pendingQuestion.questions[task.currentQuestionIndex];
    if (!currentQ || optionIndex < 0 || optionIndex >= currentQ.options.length) {
      this.logger.warn({ chatId, optionIndex }, 'Card action has invalid optionIndex — ignoring');
      return;
    }
    const syntheticMsg: IncomingMessage = {
      messageId,
      chatId,
      chatType: 'card_action',
      userId,
      text: String(optionIndex + 1),
    };
    await this.handleAnswer(syntheticMsg, task);
  }

  async handleMessage(msg: IncomingMessage): Promise<void> {
    const { chatId, text } = msg;

    // Feishu users often type command names without the leading slash. Treat
    // an exact bare "reset" as /reset so it can abort a running PTY turn and
    // clear the session instead of being queued behind the old task.
    if (text.trim().toLowerCase() === 'reset') {
      await this.slashPickers.cancel(chatId, '收到了其他命令');
      await this.commandHandler.handle({ ...msg, text: '/reset' });
      return;
    }

    // Handle commands (always allowed, even during pending questions)
    if (text.startsWith('/')) {
      // Any command supersedes an open picker (a bare /resume re-opens it).
      await this.slashPickers.cancel(chatId, '收到了其他命令');
      // Bare client-side slash commands (no argument) that we surface as a
      // selectable Feishu picker card instead of passing the argless command
      // through to the TUI (which would just open an autocomplete menu).
      if (await this.slashPickers.tryOpen(msg)) return;

      const handled = await this.commandHandler.handle(msg);
      if (handled) return;

      // Mirror /goal state locally so the card can show a persistent badge
      // across turns. The actual goal mechanism still runs inside Claude Code.
      this.mirrorGoalCommand(chatId, text);

      // Unrecognized /xxx command — pass through to Claude. isBusy, not just
      // runningTasks: a turn that is still being admitted (downloading media,
      // sending the thinking card) or winding down after /stop must not get a
      // second, concurrent turn on the same session.
      if (this.isBusy(chatId)) {
        await this.sender.sendTextNotice(
          chatId,
          '⏳ Task In Progress',
          'You have a running task. Use `/stop` to abort it, or wait for it to finish.',
          'orange',
        );
        return;
      }
      await this.executeQuery(msg);
      return;
    }

    // Between-turn AskUserQuestion reply — must run BEFORE the
    // running-task / queue branches below, because no `runningTasks` entry
    // exists for between-turn questions (they fire from the persistent
    // executor outside of any user-initiated turn). If we let the message
    // fall through, it would spawn a fresh turn that immediately blocks on
    // the still-hanging hook for 6 minutes. See:
    // [[bug_feishu_v2_mobile_action_buttons]] history and
    // PersistentClaudeExecutor.askUserQuestionHook.
    // Reply to a client-side slash-command picker (e.g. the /effort card).
    // Must run before the between-turn reply check (same rationale: no
    // runningTasks entry exists) — it re-injects `<command> <choice>`.
    if (await this.slashPickers.tryHandleReply(msg)) {
      return;
    }

    if (await this.tryHandleBetweenTurnQuestionReply(msg)) {
      return;
    }

    // Check if there's a pending question waiting for an answer
    const task = this.runningTasks.get(chatId);
    if (task && task.pendingQuestion) {
      await this.handleAnswer(msg, task);
      return;
    }

    // If a task is running (or a file is mid-download for this chat), queue
    // the message instead of starting a colliding turn.
    if (this.isBusy(chatId)) {
      // If there's a pending batch and this is a text message, merge batch into the queued text
      const batch = this.pendingBatches.get(chatId);
      if (batch && !isDefaultMediaText(msg)) {
        clearTimeout(batch.timerId);
        this.pendingBatches.delete(chatId);
        const merged = mergeBatchWithText(batch.messages, msg);
        msg = merged;
      } else if (batch && isDefaultMediaText(msg)) {
        // Another media message while task is running — just add to batch
        batch.messages.push(msg);
        clearTimeout(batch.timerId);
        batch.timerId = setTimeout(() => this.flushBatch(chatId), BATCH_DEBOUNCE_MS);
        return;
      }

      const queue = this.messageQueues.get(chatId) || [];

      // Coalesce rapid-fire messages from the same sender: if the tail of the
      // queue is already this user's message, merge into it instead of taking
      // another slot. Cross-user ordering is preserved (only the tail merges),
      // and merging is allowed even at MAX_QUEUE_SIZE since it doesn't grow the
      // queue — a user can still refine their pending message when full.
      const tail = queue[queue.length - 1];
      // [design-note P] 追加 parentId 相等判断：引用不同消息的排队消息不合并（各注入各的引文）
      // Only merge into a MESSAGE tail: a scheduled task between two messages
      // from the same sender keeps them apart so FIFO order stays truthful.
      if (tail && tail.kind === 'message' && tail.msg.userId === msg.userId && tail.msg.parentId === msg.parentId) {
        queue[queue.length - 1] = { kind: 'message', msg: mergeSameSenderMessages(tail.msg, msg) };
        this.messageQueues.set(chatId, queue);
        this.audit.log({ event: 'task_queued_merged', botName: this.config.name, chatId, userId: msg.userId, prompt: msg.text, meta: { position: queue.length } });
        await this.sender.sendTextNotice(
          chatId,
          '📋 Merged',
          `Added to your pending message (position #${queue.length}). Your messages will run together after the current task finishes.`,
          'blue',
        );
        return;
      }

      // The cap counts user messages only — queued scheduled tasks have their
      // own cap (MAX_SCHEDULED_QUEUE_SIZE) and must not crowd users out.
      if (countQueuedMessages(queue) >= MAX_QUEUE_SIZE) {
        await this.sender.sendTextNotice(
          chatId,
          '⏳ Queue Full',
          `Queue is full (${MAX_QUEUE_SIZE} pending). Use \`/stop\` to abort the current task, or wait.`,
          'orange',
        );
        return;
      }
      queue.push({ kind: 'message', msg });
      this.messageQueues.set(chatId, queue);
      this.audit.log({ event: 'task_queued', botName: this.config.name, chatId, userId: msg.userId, prompt: msg.text, meta: { position: queue.length } });
      await this.sender.sendTextNotice(
        chatId,
        '📋 Queued',
        `Your message has been queued (position #${queue.length}). It will run after the current task finishes.`,
        'blue',
      );
      return;
    }

    // Smart debounce: batch media-only messages, execute text immediately
    const isMediaOnly = isDefaultMediaText(msg);
    const batch = this.pendingBatches.get(chatId);

    if (isMediaOnly) {
      // Media message: add to batch and wait for more
      if (batch) {
        batch.messages.push(msg);
        clearTimeout(batch.timerId);
        batch.timerId = setTimeout(() => this.flushBatch(chatId), BATCH_DEBOUNCE_MS);
      } else {
        const timerId = setTimeout(() => this.flushBatch(chatId), BATCH_DEBOUNCE_MS);
        this.pendingBatches.set(chatId, { messages: [msg], timerId });
      }
      this.logger.info({ chatId, imageKey: msg.imageKey, fileKey: msg.fileKey }, 'Media message batched, waiting for more');
      return;
    }

    // Text message: if pending batch exists, merge and execute immediately
    if (batch) {
      clearTimeout(batch.timerId);
      this.pendingBatches.delete(chatId);
      const merged = mergeBatchWithText(batch.messages, msg);
      this.logger.info({ chatId, batchSize: batch.messages.length }, 'Flushing media batch with text message');
      await this.executeQuery(merged);
      return;
    }

    // Plain text, no batch: execute immediately (original behavior)
    await this.executeQuery(msg);
  }

  private async handleAnswer(msg: IncomingMessage, task: RunningTask): Promise<void> {
    const { chatId, text, imageKey } = msg;
    const pending = task.pendingQuestion!;

    if (imageKey) {
      await this.sender.sendText(chatId, '请用文字回复选择，或直接输入自定义答案。');
      return;
    }

    const trimmed = text.trim();
    const currentQuestion = pending.questions[task.currentQuestionIndex];
    if (!currentQuestion) return;

    // Parse answer for the current question
    let answerText: string;
    const num = parseInt(trimmed, 10);
    if (num >= 1 && num <= currentQuestion.options.length) {
      answerText = currentQuestion.options[num - 1].label;
    } else {
      answerText = trimmed;
    }

    // Store answer for this question. The Claude Agent SDK's
    // AskUserQuestionOutput schema (sdk-tools.d.ts) keys answers by the
    // QUESTION TEXT, not the header — the docstring on the `answers` field
    // says "question text -> answer string". Using header as the key produces
    // a structurally valid dict but the SDK's tool_result text template can't
    // interpolate it, surfacing as "User has answered your questions: ."
    // (empty) to the model and a wasted turn.
    task.collectedAnswers[currentQuestion.question] = answerText;

    this.logger.info(
      { chatId, answer: answerText, questionIndex: task.currentQuestionIndex, total: pending.questions.length, toolUseId: pending.toolUseId },
      'User answered question',
    );

    // Helper: render the dedicated question card. The question card lives
    // independent of the main streaming card (Feishu v1 vs v2 schemas can't
    // patch each other), so all answer-stage rendering goes through this
    // path, not updateCard. Stays minimal: just header + question + buttons.
    //
    // Bind `this.sender` on both the question-card path AND the fallback,
    // otherwise calling the plucked method later loses its `this` and the
    // inner `this.sender.sendCard(...)` blows up with "Cannot read
    // properties of undefined (reading 'sender')".
    const updateQ = async (qState: CardState): Promise<void> => {
      if (!task.questionCardMessageId) return;
      const upd = this.sender.updateQuestionCard
        ? this.sender.updateQuestionCard.bind(this.sender)
        : this.sender.updateCard.bind(this.sender);
      await upd(task.questionCardMessageId, qState);
    };
    const sendQ = async (qState: CardState): Promise<string | undefined> => {
      const fn = this.sender.sendQuestionCard
        ? this.sender.sendQuestionCard.bind(this.sender)
        : this.sender.sendCard.bind(this.sender);
      return fn(chatId, qState);
    };

    // Check if more questions remain in this AskUserQuestion call
    if (task.currentQuestionIndex + 1 < pending.questions.length) {
      task.currentQuestionIndex++;
      // Reset question timeout for the next question
      if (task.questionTimeoutId) {
        clearTimeout(task.questionTimeoutId);
      }
      task.questionTimeoutId = setTimeout(() => {
        this.autoAnswerRemainingQuestions(task);
      }, QUESTION_TIMEOUT_MS);

      // Update the dedicated question card to the next sub-question
      const nextQ = pending.questions[task.currentQuestionIndex];
      const displayQuestion: PendingQuestion = {
        toolUseId: pending.toolUseId,
        questions: [nextQ],
      };
      const progress = `(${task.currentQuestionIndex + 1}/${pending.questions.length})`;
      await updateQ({
        status: 'waiting_for_input',
        userPrompt: `Question ${progress}`,
        responseText: `> **Reply:** ${answerText}`,
        toolCalls: [],
        pendingQuestion: displayQuestion,
      });
      return;
    }

    // All questions in this call answered — resolve the PreToolUse hook.
    // resolveQuestion returns answers as updatedInput so the SDK short-circuits
    // its own interaction prompt; sendAnswer is only a fallback for the legacy
    // tool_result path (kept inside ExecutionHandle.resolveQuestion).
    const collectedAnswers = task.collectedAnswers;

    if (task.questionTimeoutId) {
      clearTimeout(task.questionTimeoutId);
      task.questionTimeoutId = undefined;
    }
    task.pendingQuestion = null;
    task.currentQuestionIndex = 0;
    task.collectedAnswers = {};
    task.processor.clearPendingQuestion();

    // Finalize the dedicated question card — strip buttons, show what was picked.
    const answerSummary = Object.values(collectedAnswers).length > 0
      ? Object.values(collectedAnswers).join(', ')
      : answerText;
    await updateQ({
      status: 'complete',
      userPrompt: 'Question',
      responseText: `> **Reply:** ${answerSummary}`,
      toolCalls: [],
    });
    task.questionCardMessageId = undefined;

    task.executionHandle.resolveQuestion(pending.toolUseId, collectedAnswers);

    this.logger.info({ chatId, answers: collectedAnswers, toolUseId: pending.toolUseId }, 'Resolved AskUserQuestion hook with collected answers');

    // Check if there are more queued AskUserQuestion calls (back-to-back
    // AskUserQuestion tool_uses in one assistant turn). Each call gets its
    // own fresh question card.
    const nextPending = task.processor.getPendingQuestion();
    if (nextPending) {
      task.pendingQuestion = nextPending;
      task.currentQuestionIndex = 0;
      task.collectedAnswers = {};

      const displayQuestion: PendingQuestion = {
        toolUseId: nextPending.toolUseId,
        questions: [nextPending.questions[0]],
      };
      const progress = nextPending.questions.length > 1 ? ` (1/${nextPending.questions.length})` : '';
      task.questionTimeoutId = setTimeout(() => {
        this.autoAnswerRemainingQuestions(task);
      }, QUESTION_TIMEOUT_MS);

      const newQId = await sendQ({
        status: 'waiting_for_input',
        userPrompt: progress ? `Question${progress}` : 'Question',
        responseText: '',
        toolCalls: [],
        pendingQuestion: displayQuestion,
      });
      if (newQId) task.questionCardMessageId = newQId;
      return;
    }

    // No more questions — bump the main streaming card so it visibly resumes.
    const currentState = task.processor.getCurrentState();
    await this.sender.updateCard(task.cardMessageId, {
      ...currentState,
      status: 'running',
      responseText: currentState.responseText
        ? currentState.responseText + `\n\n> **Reply:** ${answerSummary}\n\n_Continuing..._`
        : `> **Reply:** ${answerSummary}\n\n_Continuing..._`,
    });
  }

  /** Auto-answer remaining questions when timeout fires. */
  private autoAnswerRemainingQuestions(task: RunningTask): void {
    const pending = task.pendingQuestion;
    if (!pending) return;

    this.logger.warn({ chatId: task.chatId, toolUseId: pending.toolUseId }, 'Question timeout, auto-answering remaining questions');

    // Fill remaining unanswered questions with timeout message. Keyed by
    // `question` text — see handleAnswer for the SDK schema gotcha.
    for (let i = task.currentQuestionIndex; i < pending.questions.length; i++) {
      const q = pending.questions[i];
      if (!task.collectedAnswers[q.question]) {
        task.collectedAnswers[q.question] = '用户未及时回复，请自行判断继续';
      }
    }

    const collectedAnswers = task.collectedAnswers;
    task.pendingQuestion = null;
    task.currentQuestionIndex = 0;
    task.collectedAnswers = {};
    task.processor.clearPendingQuestion();

    // Finalize the dedicated question card to "(timed out)" — fire-and-forget,
    // resolveQuestion below doesn't depend on this completing.
    if (task.questionCardMessageId) {
      const upd = this.sender.updateQuestionCard
        ? this.sender.updateQuestionCard.bind(this.sender)
        : this.sender.updateCard.bind(this.sender);
      void upd(task.questionCardMessageId, {
        status: 'error',
        userPrompt: 'Question',
        responseText: '_用户未及时回复，已自动跳过_',
        toolCalls: [],
        errorMessage: 'Timed out waiting for answer',
      });
      task.questionCardMessageId = undefined;
    }

    task.executionHandle.resolveQuestion(pending.toolUseId, collectedAnswers);
  }

  /** Timer expired: merge batched media messages and execute. */
  private flushBatch(chatId: string): void {
    const batch = this.pendingBatches.get(chatId);
    if (!batch) return;
    this.pendingBatches.delete(chatId);

    const merged = mergeBatchMessages(batch.messages);
    this.logger.info({ chatId, batchSize: batch.messages.length }, 'Flushing media batch (timeout)');

    // If a task started (or another file is mid-download) during the debounce
    // window, queue instead — 真实事故：109MB 分片下载 60s 期间第二个文件直接
    // 起跑，下载完成后 nextTurn 撞车被静默吃掉。
    if (this.isBusy(chatId)) {
      const queue = this.messageQueues.get(chatId) || [];
      if (countQueuedMessages(queue) < MAX_QUEUE_SIZE) {
        queue.push({ kind: 'message', msg: merged });
        this.messageQueues.set(chatId, queue);
        this.sender.sendTextNotice(chatId, '📋 Queued', `Your ${batch.messages.length} media message(s) have been queued.`, 'blue')
          .catch(() => {});
      }
      return;
    }

    this.executeQuery(merged).catch(err => {
      this.logger.error({ err, chatId }, 'Error executing batched messages');
      if (!/abort/i.test(String(err?.message))) {
        this.sender.sendTextNotice(chatId, '❌ 文件处理失败', `${String(err?.message || err).slice(0, 300)}\n\n请把文件重发一次。`, 'red').catch(() => {});
      }
    });
  }

  private async executeQuery(msg: IncomingMessage): Promise<void> {
    // Admission marker covers the WHOLE call — including the chunked-download
    // phase that precedes runningTasks registration — so concurrent messages
    // queue instead of racing (see isBusy()).
    const release = this.admit(msg.chatId);
    try {
      await this.executeQueryInner(msg);
    } finally {
      release();
    }
  }

  /** Mark a chat as admitted; the returned release only clears this call's own token. */
  private admit(chatId: string): () => void {
    const token = Symbol('admission');
    this.admitting.set(chatId, token);
    return () => {
      if (this.admitting.get(chatId) !== token) return;
      this.admitting.delete(chatId);
      // Idle safety net: the normal path drains in the turn's finally (while
      // still admitted), but a turn ended by /stop skips that drain — stopTask
      // already removed it from runningTasks — leaving anything that queued
      // during the wind-down stranded until some unrelated message arrived.
      this.drainIfIdle(chatId);
    };
  }

  /**
   * A turn failed to START (executor acquire/spawn failed, or the executor
   * still had a turn in flight). The thinking card was already sent — finalize
   * it to an error so the user isn't left with a spinner, record the failure,
   * and drain anything that queued behind this turn.
   */
  private async failTurnStart(opts: {
    chatId: string;
    userId: string;
    prompt: string;
    /** Text for the activity log when it should differ from the prompt. */
    activityPrompt?: string;
    displayPrompt: string;
    cardMessageId?: string;
    err: unknown;
  }): Promise<string> {
    const { chatId, userId, prompt, activityPrompt, displayPrompt, cardMessageId, err } = opts;
    const errorMessage = `启动任务失败：${(err as Error)?.message || String(err)}`;
    this.logger.error({ err, chatId, userId }, 'Failed to start turn');
    this.audit.log({ event: 'task_error', botName: this.config.name, chatId, userId, prompt, error: errorMessage });
    this.emitActivity({
      type: 'task_failed', botName: this.config.name, chatId, userId, prompt: (activityPrompt ?? prompt)?.slice(0, 200),
      errorMessage, timestamp: Date.now(),
    });
    this.costTracker.record({ botName: this.config.name, userId, success: false, durationMs: 0 });
    if (cardMessageId) {
      await this.sendFinalCard(cardMessageId, {
        status: 'error',
        userPrompt: displayPrompt,
        responseText: '',
        toolCalls: [],
        errorMessage,
      }, chatId);
    }
    this.processQueue(chatId);
    return errorMessage;
  }

  private async executeQueryInner(msg: IncomingMessage): Promise<void> {
    const { userId, chatId, text, imageKey, fileKey, fileName, messageId: msgId, chatType } = msg;

    // [design-note F] 任务开始即记下发起人 = 本任务归属人。选择卡 @ 提问人时读它；
    // 任务跑的过程中别人插话（会被排队、走别的路径）不会覆盖它，@ 的始终是发起本任务的人。
    this.lastTaskRequester.set(chatId, { userId, chatType });

    const { session, engineName } = this.prepareSessionForExecution(chatId);
    const cwd = session.workingDirectory;
    const abortController = new AbortController();
    const enginePromptText = text;

    // [design-note T] 空闲 ≥3h 且已压缩过的会话：本回合开新会话并注入交接（编排见
    // maybeRolloverSession；群消息入口与 API/定时任务入口共用同一段逻辑）。
    const { rolledOver, handoffReminder } = await this.maybeRolloverSession(chatId, session, engineName, userId, 'message');

    // Prepare downloads directory (bot-isolated)
    const downloadsDir = this.config.claude.downloadsDir;
    fs.mkdirSync(downloadsDir, { recursive: true });

    // Handle image download if present
    // [design-note N] 下载失败绝不静默：prompt 里写明文件名与原因，并要求 agent 告知用户。
    // 真实事故：2026-07-20/22 两个 100MB+ 附件下载失败被吞，agent 表现得像用户从没发过文件。
    // 注意 DownloadOutcome 的失败对象是 truthy 的，成功判定必须 === true。
    let prompt = enginePromptText;
    let imagePath: string | undefined;
    let filePath: string | undefined;
    if (imageKey) {
      imagePath = attachmentSavePath(downloadsDir, 'image', imageKey);
      const res = await this.sender.downloadImage(msgId, imageKey, imagePath);
      if (res === true) {
        prompt = `${enginePromptText}\n\n[Image saved at: ${imagePath}]\nPlease use the Read tool to read and analyze this image file.`;
      } else {
        const reason = downloadFailReason(res);
        prompt = `${enginePromptText}\n\n(Note: The image attachment (key ${imageKey}) failed to download: ${reason}. Tell the user their image could not be retrieved and why.)`;
      }
    }

    // Handle file download if present
    if (fileKey && fileName) {
      filePath = attachmentSavePath(downloadsDir, 'file', fileKey, fileName);
      const res = await this.sender.downloadFile(msgId, fileKey, filePath);
      if (res === true) {
        prompt = `${enginePromptText}\n\n[File saved at: ${filePath}]\nPlease use the Read tool (for text/code files, images, PDFs) or Bash tool (for other formats) to read and analyze this file.`;
      } else {
        const reason = downloadFailReason(res);
        prompt = `${enginePromptText}\n\n(Note: The file attachment "${fileName}" failed to download: ${reason}. Tell the user their file could not be retrieved and why.)`;
      }
    }

    // Handle extra media from batched messages
    const extraPaths: string[] = [];
    let extraMediaFailures = 0; // [design-note N]
    if (msg.extraMedia && msg.extraMedia.length > 0) {
      for (const media of msg.extraMedia) {
        if (media.imageKey) {
          const p = attachmentSavePath(downloadsDir, 'image', media.imageKey);
          const res = await this.sender.downloadImage(media.messageId, media.imageKey, p);
          if (res === true) {
            extraPaths.push(p);
            prompt += `\n[Image saved at: ${p}]`;
          } else {
            extraMediaFailures++;
            prompt += `\n[Image attachment (key ${media.imageKey}) failed to download: ${downloadFailReason(res)}]`;
          }
        }
        if (media.fileKey && media.fileName) {
          const p = attachmentSavePath(downloadsDir, 'file', media.fileKey, media.fileName);
          const res = await this.sender.downloadFile(media.messageId, media.fileKey, p);
          if (res === true) {
            extraPaths.push(p);
            prompt += `\n[File saved at: ${p}]`;
          } else {
            extraMediaFailures++;
            prompt += `\n[File attachment "${media.fileName}" failed to download: ${downloadFailReason(res)}]`;
          }
        }
      }
      if (extraPaths.length > 0) {
        prompt += '\nPlease use the Read tool to analyze all the above files.';
      }
      if (extraMediaFailures > 0) {
        prompt += '\nTell the user which attachments failed to download and why.';
      }
    }

    // Prepare per-chat outputs directory
    // [design-note Q] 清空前先补扫:残留 = 漏发文件(发过即删),先发出去再清
    await this.outputHandler.sweepDir(chatId, this.outputsManager.dirFor(chatId));
    const outputsDir = this.outputsManager.prepareDir(chatId);

    // Send initial "thinking" card
    const mediaCount = 1 + (msg.extraMedia?.length || 0);
    const hasMedia = imageKey || fileKey;
    const displayPrompt = hasMedia && mediaCount > 1
      ? `🖼️ [${mediaCount} files] ${text}`
      : fileKey ? '📎 ' + text : imageKey ? '🖼️ ' + text : text;
    const processor = new StreamProcessor(displayPrompt);
    // Capture mirrored goal once at task start. New /goal messages can't
    // arrive mid-task (handleMessage rejects them with "Task In Progress"),
    // so this stays stable for the whole run.
    const activeGoal = session.activeGoal;
    const initialState: CardState = {
      status: 'thinking',
      userPrompt: displayPrompt,
      responseText: '',
      toolCalls: [],
      goalCondition: activeGoal,
    };

    const messageId = await this.sender.sendCard(chatId, initialState);

    if (!messageId) {
      this.logger.error('Failed to send initial card, aborting');
      return;
    }

    const apiContext = { botName: this.config.name, chatId, leadModePrompt: this.leadModePromptFor(chatId) };

    const rateLimiter = new RateLimiter(1500);

    // Forward-declare runningTask so the team-event callback can read it
    // before the assignment below — hooks fire from the spawned Claude
    // process at arbitrary points, not at construction time. Only assigned
    // once; `let` is required because `const` cannot be uninitialised.
    // eslint-disable-next-line prefer-const
    let runningTask: RunningTask;

    const onTeamEvent = (event: TeamEvent) => {
      if (!runningTask) return;
      const changed = this.applyTeamEvent(runningTask, event);
      if (changed && !abortController.signal.aborted) {
        rateLimiter.schedule(() => {
          if (!abortController.signal.aborted) {
            this.sender.updateCard(messageId, this.enrichWithAgentTeams({
              ...processor.getCurrentState(),
              goalCondition: activeGoal,
              teamState: runningTask.teamState,
            }, chatId));
          }
        });
      }
    };

    // [design-note P] 引用回复上下文注入：自家消息走出站台账（卡片记终版文本、
    // 媒体记 key，本地被design-note E 清掉后可回捞），他人消息走 message.get；被引媒体落地为
    // 本地文件供 agent 读取。任何失败降级为「读不到被引内容」提醒，绝不让本回合失败。
    // 注入时机在思考卡发出之后——被引大文件回捞期间用户已能看到进度卡。
    const quoteReminder = await buildQuoteContext(msg, {
      botName: this.config.name,
      ledger: this.deps?.outboundLedger,
      sender: this.sender,
      downloadsDir,
      logger: this.logger,
    });
    if (quoteReminder) {
      prompt = `${quoteReminder}\n\n${prompt}`;
    }

    // [design-note H] 把「本条消息是谁发的」注入本回合 prompt —— 桥接原本
    // 只把 sender open_id 用于审计/去重/@提醒，从不喂给模型，bot 要给「提问人」
    // 发文档权限时只能翻聊天记录猜人、容易错授（实测曾错授过人）。注入 prompt 而非
    // system prompt append：persistent 模式的 system prompt 在 executor 生命周期内
    // 固定（会把首回合提问人冻结到整个长会话），且 prompt 注入天然覆盖
    // claude/deepseek 每一个回合。API 路径（runApiTask）不经过本函数。
    if (userId) {
      prompt =
        `<system-reminder>\n` +
        `本条消息的发送者（提问人）open_id: ${userId}\n` +
        `给提问人授予文档编辑权限、@ 提问人时直接用这个 open_id，无需用 lark-cli 翻聊天记录反查。` +
        `涉及授权时仍须先校验该 open_id 在当前群成员名单内。\n` +
        `</system-reminder>\n\n` +
        prompt;
    }

    // One-shot restart reminder: if the bridge was just restarted (breadcrumb
    // from `luckagent restart/update`), prepend a system-reminder to this chat's
    // first turn so the resumed agent knows the restart already completed and
    // doesn't loop on restarting. Fires at most once per chat per restart.
    if (shouldRemindRestart(chatId)) {
      const secs = restartSecondsAgo();
      prompt =
        `<system-reminder>\n` +
        `Luckagent bridge 已于约 ${secs} 秒前被重启过（很可能是上一轮你自己执行了 luckagent restart/update —— 进程已重生、会话已恢复）。` +
        `重启已经完成，请勿再次执行 luckagent restart 或 luckagent update。` +
        `若用户说「继续」，请接着完成之前未完成的任务，而不是重启。\n` +
        `</system-reminder>\n\n` +
        prompt;
      markReminded(chatId);
      this.logger.info({ chatId, secondsAgo: secs }, 'injected post-restart reminder into first turn');
    }

    // [design-note T] 新会话首回合：交接块放最顶上（在提问人/引用/重启提醒之前）。
    if (rolledOver && handoffReminder) {
      prompt = `${handoffReminder}\n\n${prompt}`;
    }


    // All turn-starting paths (initial + retry) route through runOneTurn so
    // persistent mode is enforced consistently and stale-session retries
    // properly release the bound executor before reacquiring.
    // No maxTurns/allowedTools overrides on this path — matches the
    // runOneTurn call below, so the backend decision is identical.
    const turnBackend = this.resolveTurnExecution(engineName, {}).backend;

    // [design-note] 只清理落在系统 temp 里的下载；下载进持久项目目录（配了
    // downloadsDir 的 bot，如 <project>/inputs）的上传文件保留，方便用户之后
    // 说“再用一下那个文件”时 bot 仍能在本地找到，而不必让用户重新上传。
    const releaseTurnFiles = () => {
      const inTmp = (p: string) => p.startsWith(os.tmpdir());
      if (imagePath && inTmp(imagePath)) {
        try { fs.unlinkSync(imagePath); } catch { /* ignore */ }
      }
      if (filePath && inTmp(filePath)) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
      for (const p of extraPaths) {
        if (inTmp(p)) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
      }
      try { this.outputsManager.cleanup(outputsDir); } catch { /* ignore */ }
    };

    let executionHandle: ExecutionHandle;
    try {
      executionHandle = await this.runOneTurn(chatId, engineName, {
        prompt,
        cwd,
        abortController,
        outputsDir,
        apiContext,
        model: session.model,
        onTeamEvent,
        // [design-note T] 换新会话时不 resume（sessionId 已清，这里再显式声明一次）
        freshSession: rolledOver,
      });
    } catch (err) {
      // The thinking card is already out — never leave it spinning.
      await this.failTurnStart({ chatId, userId, prompt: text, displayPrompt, cardMessageId: messageId, err });
      releaseTurnFiles();
      return;
    }

    // Register running task
    const startTime = Date.now();
    runningTask = {
      abortController,
      startTime,
      executionHandle,
      pendingQuestion: null,
      currentQuestionIndex: 0,
      collectedAnswers: {},
      cardMessageId: messageId,
      processor,
      rateLimiter,
      chatId,
    };
    this.runningTasks.set(chatId, runningTask);
    metrics.setGauge('luckagent_active_tasks', this.runningTasks.size);

    this.audit.log({ event: 'task_start', botName: this.config.name, chatId, userId, prompt: text });
    this.emitActivity({ type: 'task_started', botName: this.config.name, chatId, userId, prompt: text?.slice(0, 200), timestamp: startTime });

    // Setup timeout
    let timedOut = false;
    let idledOut = false;
    const timeoutId = setTimeout(() => {
      this.logger.warn({ chatId, userId }, 'Task timeout, aborting');
      timedOut = true;
      executionHandle.finish();
      abortController.abort();
    }, TASK_TIMEOUT_MS);

    // Idle detection: reset timer on every stream message. Background tasks can
    // legitimately stay silent for a long time, so we only abort after the hard
    // idle timeout and do not send short "stalled" warnings.
    let idleTimerId: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimerId) clearTimeout(idleTimerId);
      idleTimerId = setTimeout(() => {
        this.logger.warn({ chatId, userId }, 'Task idle timeout (1h no stream), aborting');
        idledOut = true;
        executionHandle.finish();
        abortController.abort();
      }, IDLE_TIMEOUT_MS);
    };
    resetIdleTimer();

    let lastState: CardState = initialState;

    // [design-note X] A lead's turn mostly sits in one blocking `teams wait`
    // while members work elsewhere, so no stream events arrive to refresh the
    // card. Re-render it periodically with the team snapshot (members, open
    // tasks, each running member's latest step) until the stream ends.
    let leadProgressTimer: ReturnType<typeof setInterval> | undefined;
    const stopLeadProgress = () => {
      if (leadProgressTimer) clearInterval(leadProgressTimer);
      leadProgressTimer = undefined;
    };
    if (this.config.leadTeam && !isTeamMemberChat(chatId)) {
      leadProgressTimer = setInterval(() => {
        if (abortController.signal.aborted || lastState.status === 'complete' || lastState.status === 'error') return;
        const snapshotState = lastState;
        rateLimiter.schedule(() => {
          if (!abortController.signal.aborted && leadProgressTimer) {
            this.sender.updateCard(messageId, this.enrichWithAgentTeams(snapshotState, chatId));
          }
        });
      }, leadProgressRefreshMs());
      leadProgressTimer.unref?.();
    }

    try {
      for await (const message of executionHandle.stream) {
        if (abortController.signal.aborted) break;
        resetIdleTimer();

        const state = processor.processMessage(message);
        if (activeGoal) state.goalCondition = activeGoal;
        if (runningTask.teamState) state.teamState = runningTask.teamState;
        lastState = state;

        // Update session ID if discovered
        const newSessionId = processor.getSessionId();
        if (newSessionId && (newSessionId !== session.sessionId || session.sessionIdEngine !== engineName)) {
          this.sessionManager.setSessionId(chatId, newSessionId, engineName);
        }

        // Check if we hit a waiting_for_input state
        if (state.status === 'waiting_for_input' && state.pendingQuestion) {
          // PTY backend: the AskUserQuestion menu blocks before flushing its
          // jsonl record, so it's surfaced from the SCREEN by the executor's
          // interactive-tool watcher the moment the menu renders. The tool_use
          // record only reaches THIS stream AFTER the user already answered (the
          // flush), so surfacing it here would be a post-answer DUPLICATE card.
          // The synthetic-id watcher path owns AUQ on PTY — just clear and skip.
          // (Mirrors the continuation-stream guard above.)
          if (turnBackend === 'pty') {
            processor.clearPendingQuestion();
            continue;
          }
          // Only initialize tracking when we see a NEW question call (different toolUseId).
          // Multi-question calls (same toolUseId, advance currentQuestionIndex) reuse the
          // already-sent question card via updateQuestionCard below.
          const isNewQuestionCall =
            !runningTask.pendingQuestion ||
            runningTask.pendingQuestion.toolUseId !== state.pendingQuestion.toolUseId;
          if (isNewQuestionCall) {
            runningTask.pendingQuestion = state.pendingQuestion;
            runningTask.currentQuestionIndex = 0;
            runningTask.collectedAnswers = {};
            runningTask.questionCardMessageId = undefined; // a fresh question card will be sent
          }

          await rateLimiter.flush();

          // Non-null after the isNewQuestionCall branch assigned it (or it was already set)
          const pending = runningTask.pendingQuestion!;
          const currentQ = pending.questions[runningTask.currentQuestionIndex];
          const displayQuestion: PendingQuestion = {
            toolUseId: pending.toolUseId,
            questions: currentQ ? [currentQ] : pending.questions,
          };
          const progress = pending.questions.length > 1
            ? ` (${runningTask.currentQuestionIndex + 1}/${pending.questions.length})`
            : '';

          // 1) Update the MAIN streaming card without the pendingQuestion field,
          //    so it stays clean v2 (Feishu refuses to patch v2 ↔ v1, and v2
          //    mobile silently drops the button block anyway). Show only a
          //    pointer note in the response so the user knows where to look.
          const mainCardHint = progress
            ? `_Waiting for your answer to the question card${progress} below…_`
            : '_Waiting for your answer to the question card below…_';
          await this.sender.updateCard(messageId, {
            ...state,
            pendingQuestion: undefined,
            responseText: state.responseText
              ? state.responseText + '\n\n' + mainCardHint
              : mainCardHint,
          });

          // 2) Send / update a DEDICATED question card (v1 on Feishu) — this is
          //    where the option buttons live. See memory:
          //    bug-feishu-v2-mobile-action-buttons.
          const questionCardState: CardState = {
            status: 'waiting_for_input',
            userPrompt: progress ? `Question${progress}` : 'Question',
            responseText: '',
            toolCalls: [],
            pendingQuestion: displayQuestion,
          };
          if (runningTask.questionCardMessageId && this.sender.updateQuestionCard) {
            await this.sender.updateQuestionCard(runningTask.questionCardMessageId, questionCardState);
          } else {
            // Bind explicitly — `this.sender.sendQuestionCard ?? ...bind(...)`
            // would pluck the method off without `this`, and calling it
            // later throws "Cannot read properties of undefined (reading
            // 'sender')" inside the Feishu adapter.
            const sendQ = this.sender.sendQuestionCard
              ? this.sender.sendQuestionCard.bind(this.sender)
              : this.sender.sendCard.bind(this.sender);
            const qMsgId = await sendQ(chatId, questionCardState);
            if (qMsgId) {
              runningTask.questionCardMessageId = qMsgId;
              void this.atRequesterForQuestion(chatId); // [design-note F] @ 提问人
            } else {
              // Sender refused. Fall back to the legacy in-card render so the
              // user still sees the question (even if mobile renders without
              // buttons — text fallback "type the number" still works).
              this.logger.warn({ chatId }, 'sendQuestionCard returned no messageId; falling back to inline render');
              await this.sender.updateCard(messageId, {
                ...state,
                pendingQuestion: displayQuestion,
                responseText: progress
                  ? (state.responseText || '') + (state.responseText ? '\n\n' : '') + `_Question${progress}_`
                  : state.responseText,
              });
            }
          }

          // Set/reset timeout for auto-answer
          if (runningTask.questionTimeoutId) {
            clearTimeout(runningTask.questionTimeoutId);
          }
          runningTask.questionTimeoutId = setTimeout(() => {
            this.autoAnswerRemainingQuestions(runningTask);
          }, QUESTION_TIMEOUT_MS);

          continue;
        }

        // Detect SDK-handled tools for side effects (plan content display).
        // Do NOT call sendAnswer — the SDK auto-responds in bypassPermissions mode.
        // Sending a duplicate tool_result causes API 400 errors.
        const sdkTools = processor.drainSdkHandledTools();
        for (const tool of sdkTools) {
          this.logger.info({ chatId, toolName: tool.name, toolUseId: tool.toolUseId }, 'Detected SDK-handled tool');
          if (tool.name === 'ExitPlanMode') {
            // Skip if the approval flow already showed this plan up-front.
            if (this.exitPlanCardsShown.delete(chatId)) {
              this.logger.debug({ chatId, toolUseId: tool.toolUseId }, 'Plan already shown via approval card; skipping duplicate');
            } else {
              await this.sendPlanContent(chatId, processor, state);
            }
          }
        }

        // If we just got a message after answering a question, clear timeout state
        if (runningTask.pendingQuestion === null && runningTask.questionTimeoutId) {
          clearTimeout(runningTask.questionTimeoutId);
          runningTask.questionTimeoutId = undefined;
        }

        // Break on final states
        if (state.status === 'complete' || state.status === 'error') {
          break;
        }

        // Throttled card update for non-final states (skip if aborted)
        if (!abortController.signal.aborted) {
          rateLimiter.schedule(() => {
            if (!abortController.signal.aborted) {
              this.sender.updateCard(messageId, this.enrichWithAgentTeams(state, chatId));
            }
          });
        }
      }

      stopLeadProgress();
      await rateLimiter.cancelAndWait();

      // Force terminal state if stream ended without one
      if (lastState.status !== 'complete' && lastState.status !== 'error') {
        if (timedOut) {
          lastState = { ...lastState, status: 'error', errorMessage: TASK_TIMEOUT_MESSAGE };
        } else if (idledOut) {
          lastState = { ...lastState, status: 'error', errorMessage: IDLE_TIMEOUT_MESSAGE };
        } else if (abortController.signal.aborted) {
          lastState = { ...lastState, status: 'error', errorMessage: 'Task was stopped' };
        } else {
          this.logger.warn({ chatId }, 'Stream ended without result message, forcing complete state');
          lastState = {
            ...lastState,
            status: lastState.responseText ? 'complete' : 'error',
            errorMessage: lastState.responseText ? undefined : 'Claude session ended unexpectedly',
          };
        }
      }

      // Auto-retry with fresh session when Claude can't find the conversation
      if (lastState.status === 'error' && isStaleSessionError(lastState.errorMessage) && session.sessionId) {
        this.logger.info({ chatId }, 'Stale session detected, retrying with fresh session');
        this.sessionManager.resetSession(chatId);
        lastState = { ...lastState, status: 'running', errorMessage: undefined };
        await this.sender.updateCard(messageId, { ...lastState, responseText: '_Session expired, retrying..._' });

        // Retry via the shared chokepoint so the persistent executor is
        // released-then-reacquired (its start() is bound to the now-stale
        // sessionId; without release, acquire would return the same broken
        // instance).
        const retryHandle = await this.runOneTurn(chatId, engineName, {
          prompt, cwd, abortController, outputsDir, apiContext, model: session.model,
          onTeamEvent, freshSession: true,
        });
        executionHandle.finish();
        runningTask.executionHandle = retryHandle;
        // Timeout / idle timers and the finally block act on `executionHandle`;
        // point them at the live retry handle, not the finished one.
        executionHandle = retryHandle;

        for await (const message of retryHandle.stream) {
          if (abortController.signal.aborted) break;
          resetIdleTimer();
          const state = processor.processMessage(message);
          lastState = state;
          const newSid = processor.getSessionId();
          if (newSid) this.sessionManager.setSessionId(chatId, newSid, engineName);
          if (state.status === 'complete' || state.status === 'error') break;
          rateLimiter.schedule(() => { this.sender.updateCard(messageId, this.enrichWithAgentTeams(state, chatId)); });
        }
        await rateLimiter.cancelAndWait();
      }

      // Auto-retry with fresh session on context overflow (e.g. third-party models without compaction)
      if (lastState.status === 'error' && isContextOverflowError(lastState.errorMessage) && session.sessionId) {
        this.logger.info({ chatId }, 'Context overflow detected, retrying with fresh session');
        this.sessionManager.resetSession(chatId);
        lastState = { ...lastState, status: 'running', errorMessage: undefined };
        await this.sender.updateCard(messageId, { ...lastState, responseText: '_Context limit reached, starting fresh session..._' });

        const retryHandle = await this.runOneTurn(chatId, engineName, {
          prompt, cwd, abortController, outputsDir, apiContext, model: session.model,
          onTeamEvent, freshSession: true,
        });
        executionHandle.finish();
        runningTask.executionHandle = retryHandle;
        // Timeout / idle timers and the finally block act on `executionHandle`;
        // point them at the live retry handle, not the finished one.
        executionHandle = retryHandle;

        for await (const message of retryHandle.stream) {
          if (abortController.signal.aborted) break;
          resetIdleTimer();
          const state = processor.processMessage(message);
          lastState = state;
          const newSid = processor.getSessionId();
          if (newSid) this.sessionManager.setSessionId(chatId, newSid, engineName);
          if (state.status === 'complete' || state.status === 'error') break;
          rateLimiter.schedule(() => { this.sender.updateCard(messageId, this.enrichWithAgentTeams(state, chatId)); });
        }
        await rateLimiter.cancelAndWait();
      }

      await this.sendFinalCard(messageId, lastState, chatId);

      // Audit + cost tracking
      const durationMs = Date.now() - startTime;
      const auditEvent = timedOut ? 'task_timeout' as const
        : idledOut ? 'task_idle_timeout' as const
        : lastState.status === 'error' ? 'task_error' as const
        : 'task_complete' as const;
      this.audit.log({
        event: auditEvent,
        botName: this.config.name, chatId, userId, prompt: text,
        durationMs, costUsd: lastState.costUsd, error: lastState.errorMessage,
      });
      this.emitActivity({
        type: lastState.status === 'complete' ? 'task_completed' : 'task_failed',
        botName: this.config.name, chatId, userId, prompt: text?.slice(0, 200),
        responsePreview: lastState.responseText?.slice(0, 200),
        costUsd: lastState.costUsd, durationMs, errorMessage: lastState.errorMessage,
        timestamp: Date.now(),
      });
      this.costTracker.record({ botName: this.config.name, userId, success: lastState.status === 'complete', costUsd: lastState.costUsd, durationMs });
      metrics.incCounter('luckagent_tasks_total');
      metrics.incCounter('luckagent_tasks_by_status', lastState.status === 'complete' ? 'success' : 'error');
      metrics.observeHistogram('luckagent_task_duration_seconds', durationMs / 1000);
      if (lastState.costUsd) metrics.observeHistogram('luckagent_task_cost_usd', lastState.costUsd);

      // Record in cross-platform session registry
      this.recordSession(chatId, displayPrompt, lastState.responseText, processor.getSessionId(), lastState.costUsd, durationMs);

      // Send completion notification for long-running tasks (>10s) so user gets a Feishu push
      await sendCompletionNotice({
        sender: this.sender,
        config: this.config,
        logger: this.logger,
        chatId,
        state: lastState,
        durationMs,
        // [design-note] 仅群聊:完成通知作为「引用回复」发到触发消息上,让提问人
        // 在答案就绪时才被通知(而不是开始思考时)。私聊传 undefined,行为不变。
        replyToMessageId: chatType === 'group' ? msgId : undefined,
      });

      // Send any output files produced by Claude
      await this.outputHandler.sendOutputFiles(chatId, outputsDir, processor, lastState);
    } catch (err: any) {
      this.logger.error({ err, chatId, userId }, 'Claude execution error');

      // Auto-retry with fresh session when Claude can't find the conversation or context overflows
      const errMsg: string = err.message || '';
      if ((isStaleSessionError(errMsg) || isContextOverflowError(errMsg)) && session.sessionId) {
        const isOverflow = isContextOverflowError(errMsg);
        this.logger.info({ chatId, isOverflow }, isOverflow ? 'Context overflow in catch, retrying with fresh session' : 'Stale session detected in catch, retrying with fresh session');
        this.sessionManager.resetSession(chatId);
        const retryMsg = isOverflow ? '_Context limit reached, starting fresh session..._' : '_Session expired, retrying..._';
        await this.sender.updateCard(messageId, { ...lastState, status: 'running', responseText: retryMsg });

        try {
          const retryHandle = await this.runOneTurn(chatId, engineName, {
            prompt, cwd, abortController, outputsDir, apiContext, model: session.model,
            onTeamEvent, freshSession: true,
          });
          executionHandle.finish();
          runningTask.executionHandle = retryHandle;
          // Timeout / idle timers and the finally block act on `executionHandle`;
          // point them at the live retry handle, not the finished one.
          executionHandle = retryHandle;

          for await (const message of retryHandle.stream) {
            if (abortController.signal.aborted) break;
            resetIdleTimer();
            const state = processor.processMessage(message);
            lastState = state;
            const newSid = processor.getSessionId();
            if (newSid) this.sessionManager.setSessionId(chatId, newSid, engineName);
            if (state.status === 'complete' || state.status === 'error') break;
            rateLimiter.schedule(() => { this.sender.updateCard(messageId, this.enrichWithAgentTeams(state, chatId)); });
          }
          await rateLimiter.cancelAndWait();
          await this.sendFinalCard(messageId, lastState, chatId);

          const durationMs = Date.now() - startTime;
          this.audit.log({
            event: lastState.status === 'error' ? 'task_error' : 'task_complete',
            botName: this.config.name, chatId, userId, prompt: text,
            durationMs, costUsd: lastState.costUsd, error: lastState.errorMessage,
          });
          this.emitActivity({
            type: lastState.status === 'complete' ? 'task_completed' : 'task_failed',
            botName: this.config.name, chatId, userId, prompt: text?.slice(0, 200),
            responsePreview: lastState.responseText?.slice(0, 200),
            costUsd: lastState.costUsd, durationMs, errorMessage: lastState.errorMessage,
            timestamp: Date.now(),
          });
          this.costTracker.record({ botName: this.config.name, userId, success: lastState.status === 'complete', costUsd: lastState.costUsd, durationMs });
          metrics.incCounter('luckagent_tasks_total');
          metrics.incCounter('luckagent_tasks_by_status', lastState.status === 'complete' ? 'success' : 'error');

          this.recordSession(chatId, displayPrompt, lastState.responseText, processor.getSessionId(), lastState.costUsd, durationMs);
          await sendCompletionNotice({
            sender: this.sender,
            config: this.config,
            logger: this.logger,
            chatId,
            state: lastState,
            durationMs,
            // [design-note] 仅群聊:完成通知作为引用回复,通知落在答案就绪时(见另一处同款注释)
            replyToMessageId: chatType === 'group' ? msgId : undefined,
          });
          await this.outputHandler.sendOutputFiles(chatId, outputsDir, processor, lastState);
          return; // skip the normal error handling below
        } catch (retryErr: any) {
          this.logger.error({ err: retryErr, chatId }, 'Retry after stale session also failed');
          lastState = { ...lastState, status: 'error', errorMessage: retryErr.message || 'Retry failed' };
        }
      }

      const durationMs = Date.now() - startTime;
      this.audit.log({
        event: 'task_error', botName: this.config.name, chatId, userId, prompt: text,
        durationMs, error: err.message || 'Unknown error',
      });
      this.emitActivity({
        type: 'task_failed', botName: this.config.name, chatId, userId, prompt: text?.slice(0, 200),
        errorMessage: err.message || 'Unknown error', durationMs, timestamp: Date.now(),
      });
      this.costTracker.record({ botName: this.config.name, userId, success: false, durationMs });
      metrics.incCounter('luckagent_tasks_total');
      metrics.incCounter('luckagent_tasks_by_status', 'error');

      const errorState: CardState = {
        status: 'error',
        userPrompt: displayPrompt,
        responseText: lastState.responseText,
        toolCalls: lastState.toolCalls,
        errorMessage: err.message || 'Unknown error',
      };
      await rateLimiter.cancelAndWait();
      await this.sendFinalCard(messageId, errorState, chatId);
    } finally {
      clearTimeout(timeoutId);
      stopLeadProgress();
      if (idleTimerId) clearTimeout(idleTimerId);
      if (runningTask.questionTimeoutId) {
        clearTimeout(runningTask.questionTimeoutId);
      }
      try { executionHandle.finish(); } catch (e) { this.logger.warn({ err: e, chatId }, 'Error finishing execution handle'); }
      // Only delete if this is still our task (guards against stopTask race condition)
      if (this.runningTasks.get(chatId) === runningTask) {
        this.runningTasks.delete(chatId);
        metrics.setGauge('luckagent_active_tasks', this.runningTasks.size);
        this.processQueue(chatId);
      }
      releaseTurnFiles();
    }
  }

  async executeApiTask(options: ApiTaskOptions): Promise<ApiTaskResult> {
    // Busy check and admission happen synchronously, before the first await:
    // rollover / sweepDir / sendCard below all yield, and a user message
    // arriving then must queue instead of starting a colliding turn.
    if (this.isBusy(options.chatId)) {
      return { success: false, responseText: '', error: 'Chat is busy with another task' };
    }
    const release = this.admit(options.chatId);
    try {
      return await this.executeApiTaskInner(options);
    } finally {
      release();
    }
  }

  private async executeApiTaskInner(options: ApiTaskOptions): Promise<ApiTaskResult> {
    const { prompt, chatId, userId = 'api', sendCards = false } = options;
    const activityPrompt = (options.activityPrompt ?? prompt)?.slice(0, 200);

    const { session, engineName } = this.prepareSessionForApiExecution(chatId, options.engine);
    const cwd = session.workingDirectory;
    const abortController = new AbortController();

    // [design-note T] 定时任务（群日报）/ API 任务 / 跨 bot 委派也走换新判定——否则早 7 点
    // 的日报会在旧会话里跑并把空闲计时归零，白天第一条人话要到 3 小时后才换新。
    // 带 maxTurns / allowedTools 的受限回合（语音等）不参与：它们本就走一次性 legacy spawn。
    let taskPrompt = prompt;
    let rolledOver = false;
    if (options.maxTurns === undefined && options.allowedTools === undefined) {
      const r = await this.maybeRolloverSession(chatId, session, engineName, userId, 'api');
      rolledOver = r.rolledOver;
      if (r.rolledOver && r.handoffReminder) taskPrompt = `${r.handoffReminder}\n\n${prompt}`;
    }

    // [design-note Q] 清空前先补扫:残留 = 漏发文件(发过即删),先发出去再清
    await this.outputHandler.sweepDir(chatId, this.outputsManager.dirFor(chatId));
    const outputsDir = this.outputsManager.prepareDir(chatId);

    const displayPrompt = prompt;
    const processor = new StreamProcessor(displayPrompt);
    const rateLimiter = new RateLimiter(1500);
    const activeGoal = session.activeGoal;

    const initialState: CardState = {
      status: 'thinking',
      userPrompt: displayPrompt,
      responseText: '',
      toolCalls: [],
      goalCondition: activeGoal,
    };

    let messageId: string | undefined;
    if (sendCards) {
      messageId = await this.sender.sendCard(chatId, initialState);
    }

    // Generate a messageId for onUpdate even if sendCards is false
    const effectiveMessageId = messageId || `api-${chatId}-${Date.now()}`;
    options.onUpdate?.(initialState, effectiveMessageId, false);

    const apiContext = { botName: this.config.name, chatId, groupMembers: options.groupMembers, groupId: options.groupId, leadModePrompt: this.leadModePromptFor(chatId) };

    // Forward-declare for the onTeamEvent closure below (only assigned once;
    // const cannot be uninitialised — see same pattern in executeQuery).
    // eslint-disable-next-line prefer-const
    let runningTask: RunningTask;

    const onTeamEvent = (event: TeamEvent) => {
      if (!runningTask) return;
      const changed = this.applyTeamEvent(runningTask, event);
      if (changed && sendCards && messageId && !abortController.signal.aborted) {
        rateLimiter.schedule(() => {
          if (!abortController.signal.aborted) {
            this.sender.updateCard(messageId!, this.enrichWithAgentTeams({
              ...processor.getCurrentState(),
              goalCondition: activeGoal,
              teamState: runningTask.teamState,
            }, chatId));
          }
        });
      }
    };

    // Persistent vs legacy executor — see executeQuery for the same pattern.
    // API task path also honors the feature flag, but only for Claude engine
    // and only when no per-turn maxTurns/allowedTools overrides are supplied
    // (those mid-stream knobs are baked into the legacy executor's per-turn
    // options; persistent executor would need additional plumbing to apply
    // them per-turn — runOneTurn falls back to legacy spawn automatically
    // when those are set.
    let executionHandle: ExecutionHandle;
    try {
      executionHandle = await this.runOneTurn(chatId, engineName, {
        prompt: taskPrompt,
        cwd,
        abortController,
        outputsDir,
        apiContext,
        maxTurns: options.maxTurns,
        model: options.model ?? session.model,
        allowedTools: options.allowedTools,
        onTeamEvent,
        // [design-note T] 换新会话时不 resume
        freshSession: rolledOver,
      });
    } catch (err) {
      const error = await this.failTurnStart({ chatId, userId, prompt, activityPrompt, displayPrompt, cardMessageId: messageId, err });
      options.onUpdate?.({ ...initialState, status: 'error', errorMessage: error }, effectiveMessageId, true);
      try { this.outputsManager.cleanup(outputsDir); } catch { /* ignore */ }
      return { success: false, responseText: '', error };
    }

    const startTime = Date.now();
    runningTask = {
      abortController,
      startTime,
      executionHandle,
      pendingQuestion: null,
      currentQuestionIndex: 0,
      collectedAnswers: {},
      cardMessageId: messageId || '',
      processor,
      rateLimiter,
      chatId,
    };
    this.runningTasks.set(chatId, runningTask);
    metrics.setGauge('luckagent_active_tasks', this.runningTasks.size);

    this.audit.log({ event: 'api_task_start', botName: this.config.name, chatId, userId, prompt });
    this.emitActivity({ type: 'task_started', botName: this.config.name, chatId, userId, prompt: activityPrompt, timestamp: startTime });

    let timedOut = false;
    let idledOut = false;
    const timeoutId = setTimeout(() => {
      this.logger.warn({ chatId, userId }, 'API task timeout, aborting');
      timedOut = true;
      executionHandle.finish();
      abortController.abort();
    }, TASK_TIMEOUT_MS);

    let idleTimerId: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimerId) clearTimeout(idleTimerId);
      idleTimerId = setTimeout(() => {
        this.logger.warn({ chatId, userId }, 'API task idle timeout (1h no stream), aborting');
        idledOut = true;
        executionHandle.finish();
        abortController.abort();
      }, IDLE_TIMEOUT_MS);
    };
    resetIdleTimer();

    let lastState: CardState = {
      status: 'thinking',
      userPrompt: displayPrompt,
      responseText: '',
      toolCalls: [],
      goalCondition: activeGoal,
    };

    try {
      for await (const message of executionHandle.stream) {
        if (abortController.signal.aborted) break;
        resetIdleTimer();

        const state = processor.processMessage(message);
        if (activeGoal) state.goalCondition = activeGoal;
        if (runningTask.teamState) state.teamState = runningTask.teamState;
        lastState = state;

        const newSessionId = processor.getSessionId();
        if (newSessionId && (newSessionId !== session.sessionId || session.sessionIdEngine !== engineName)) {
          this.sessionManager.setSessionId(chatId, newSessionId, engineName);
        }

        if (state.status === 'waiting_for_input' && state.pendingQuestion) {
          const pending = state.pendingQuestion;
          if (options.onQuestion) {
            // Notify the caller about the question state
            options.onUpdate?.(state, effectiveMessageId, false);
            // Wait for the caller to provide an answer
            const answerJson = await options.onQuestion(pending);
            processor.clearPendingQuestion();
            // Parse answers from the caller's JSON and resolve the PreToolUse hook.
            try {
              const parsed = JSON.parse(answerJson);
              executionHandle.resolveQuestion(pending.toolUseId, parsed.answers || {});
            } catch {
              executionHandle.resolveQuestion(pending.toolUseId, { _answer: answerJson });
            }
          } else {
            // Auto-answer when no onQuestion handler is provided
            processor.clearPendingQuestion();
            executionHandle.resolveQuestion(pending.toolUseId, { _auto: 'Please decide on your own and proceed.' });
          }
          continue;
        }

        // Detect SDK-handled tools for side effects only (no sendAnswer).
        const sdkTools = processor.drainSdkHandledTools();
        for (const tool of sdkTools) {
          this.logger.info({ chatId, toolName: tool.name, toolUseId: tool.toolUseId }, 'API task: detected SDK-handled tool');
          if (tool.name === 'ExitPlanMode' && sendCards) {
            if (this.exitPlanCardsShown.delete(chatId)) {
              this.logger.debug({ chatId, toolUseId: tool.toolUseId }, 'Plan already shown via approval card; skipping duplicate');
            } else {
              await this.sendPlanContent(chatId, processor, state);
            }
          }
        }

        if (state.status === 'complete' || state.status === 'error') {
          break;
        }

        if (sendCards && messageId) {
          rateLimiter.schedule(() => {
            this.sender.updateCard(messageId!, this.enrichWithAgentTeams(state, chatId));
          });
        }
        options.onUpdate?.(state, effectiveMessageId, false);
      }

      await rateLimiter.cancelAndWait();

      if (lastState.status !== 'complete' && lastState.status !== 'error') {
        if (timedOut) {
          lastState = { ...lastState, status: 'error', errorMessage: TASK_TIMEOUT_MESSAGE };
        } else if (idledOut) {
          lastState = { ...lastState, status: 'error', errorMessage: IDLE_TIMEOUT_MESSAGE };
        } else if (abortController.signal.aborted) {
          lastState = { ...lastState, status: 'error', errorMessage: 'Task was stopped' };
        } else {
          lastState = {
            ...lastState,
            status: lastState.responseText ? 'complete' : 'error',
            errorMessage: lastState.responseText ? undefined : 'Claude session ended unexpectedly',
          };
        }
      }

      // Auto-retry with fresh session when Claude can't find the conversation or context overflows
      if (lastState.status === 'error' && (isStaleSessionError(lastState.errorMessage) || isContextOverflowError(lastState.errorMessage)) && session.sessionId) {
        const isOverflow = isContextOverflowError(lastState.errorMessage);
        this.logger.info({ chatId, isOverflow }, isOverflow ? 'API task: context overflow, retrying with fresh session' : 'API task: stale session detected, retrying with fresh session');
        this.sessionManager.resetSession(chatId);
        const retryMsg = isOverflow ? '_Context limit reached, starting fresh session..._' : '_Session expired, retrying..._';
        if (sendCards && messageId) {
          await this.sender.updateCard(messageId, { ...lastState, status: 'running', responseText: retryMsg });
        }

        const retryHandle = await this.runOneTurn(chatId, engineName, {
          prompt, cwd, abortController, outputsDir, apiContext,
          model: options.model ?? session.model,
          onTeamEvent, freshSession: true,
        });
        executionHandle.finish();
        runningTask.executionHandle = retryHandle;
        // Timeout / idle timers and the finally block act on `executionHandle`;
        // point them at the live retry handle, not the finished one.
        executionHandle = retryHandle;

        for await (const message of retryHandle.stream) {
          if (abortController.signal.aborted) break;
          resetIdleTimer();
          const state = processor.processMessage(message);
          lastState = state;
          const newSid = processor.getSessionId();
          if (newSid) this.sessionManager.setSessionId(chatId, newSid, engineName);
          if (state.status === 'complete' || state.status === 'error') break;
          if (sendCards && messageId) {
            rateLimiter.schedule(() => { this.sender.updateCard(messageId!, this.enrichWithAgentTeams(state, chatId)); });
          }
          options.onUpdate?.(state, effectiveMessageId, false);
        }
        await rateLimiter.cancelAndWait();
      }

      if (sendCards && messageId) {
        await this.sendFinalCard(messageId, lastState, chatId);
      }
      options.onUpdate?.(lastState, effectiveMessageId, true);

      await this.outputHandler.sendOutputFiles(chatId, outputsDir, processor, lastState);

      // Notify web clients about output files before cleanup
      if (options.onOutputFiles) {
        const outputFiles = this.outputsManager.scanOutputs(outputsDir);
        if (outputFiles.length > 0) options.onOutputFiles(outputFiles);
      }

      const durationMs = Date.now() - startTime;
      this.audit.log({
        event: 'api_task_complete', botName: this.config.name, chatId, userId, prompt,
        durationMs, costUsd: lastState.costUsd, error: lastState.errorMessage,
      });
      this.emitActivity({
        type: lastState.status === 'complete' ? 'task_completed' : 'task_failed',
        botName: this.config.name, chatId, userId, prompt: activityPrompt,
        responsePreview: lastState.responseText?.slice(0, 200),
        costUsd: lastState.costUsd, durationMs, errorMessage: lastState.errorMessage,
        timestamp: Date.now(),
      });
      this.costTracker.record({ botName: this.config.name, userId, success: lastState.status === 'complete', costUsd: lastState.costUsd, durationMs });
      metrics.incCounter('luckagent_api_tasks_total');
      metrics.observeHistogram('luckagent_task_duration_seconds', durationMs / 1000);
      if (lastState.costUsd) metrics.observeHistogram('luckagent_task_cost_usd', lastState.costUsd);

      // Record in cross-platform session registry
      this.recordSession(chatId, prompt, lastState.responseText, processor.getSessionId(), lastState.costUsd, durationMs);

      return {
        success: lastState.status === 'complete',
        responseText: lastState.responseText,
        sessionId: processor.getSessionId(),
        costUsd: lastState.costUsd,
        durationMs,
        error: lastState.errorMessage,
      };
    } catch (err: any) {
      this.logger.error({ err, chatId, userId }, 'API task execution error');

      // Auto-retry with fresh session when Claude can't find the conversation or context overflows
      const errMsg: string = err.message || '';
      if ((isStaleSessionError(errMsg) || isContextOverflowError(errMsg)) && session.sessionId) {
        const isOverflow = isContextOverflowError(errMsg);
        this.logger.info({ chatId, isOverflow }, isOverflow ? 'API task: context overflow in catch, retrying with fresh session' : 'API task: stale session in catch, retrying with fresh session');
        this.sessionManager.resetSession(chatId);
        const retryMsg = isOverflow ? '_Context limit reached, starting fresh session..._' : '_Session expired, retrying..._';
        if (sendCards && messageId) {
          await this.sender.updateCard(messageId, { ...lastState, status: 'running', responseText: retryMsg });
        }

        try {
          const retryHandle = await this.runOneTurn(chatId, engineName, {
            prompt, cwd, abortController, outputsDir, apiContext,
            model: options.model ?? session.model,
            onTeamEvent, freshSession: true,
          });
          executionHandle.finish();
          runningTask.executionHandle = retryHandle;
          // Timeout / idle timers and the finally block act on `executionHandle`;
          // point them at the live retry handle, not the finished one.
          executionHandle = retryHandle;

          for await (const message of retryHandle.stream) {
            if (abortController.signal.aborted) break;
            resetIdleTimer();
            const state = processor.processMessage(message);
            lastState = state;
            const newSid = processor.getSessionId();
            if (newSid) this.sessionManager.setSessionId(chatId, newSid, engineName);
            if (state.status === 'complete' || state.status === 'error') break;
            if (sendCards && messageId) {
              rateLimiter.schedule(() => { this.sender.updateCard(messageId!, this.enrichWithAgentTeams(state, chatId)); });
            }
            options.onUpdate?.(state, effectiveMessageId, false);
          }
          await rateLimiter.cancelAndWait();

          if (sendCards && messageId) {
            await this.sendFinalCard(messageId, lastState, chatId);
          }
          options.onUpdate?.(lastState, effectiveMessageId, true);

          await this.outputHandler.sendOutputFiles(chatId, outputsDir, processor, lastState);

          if (options.onOutputFiles) {
            const outputFiles = this.outputsManager.scanOutputs(outputsDir);
            if (outputFiles.length > 0) options.onOutputFiles(outputFiles);
          }

          const retryDurationMs = Date.now() - startTime;
          this.emitActivity({
            type: lastState.status === 'complete' ? 'task_completed' : 'task_failed',
            botName: this.config.name, chatId, userId, prompt: activityPrompt,
            responsePreview: lastState.responseText?.slice(0, 200),
            costUsd: lastState.costUsd, durationMs: retryDurationMs, errorMessage: lastState.errorMessage,
            timestamp: Date.now(),
          });

          return {
            success: lastState.status === 'complete',
            responseText: lastState.responseText,
            sessionId: processor.getSessionId(),
            costUsd: lastState.costUsd,
            durationMs: retryDurationMs,
            error: lastState.errorMessage,
          };
        } catch (retryErr: any) {
          this.logger.error({ err: retryErr, chatId }, 'API task retry after stale session also failed');
          // Fall through to normal error handling
        }
      }

      if (sendCards && messageId) {
        const errorState: CardState = {
          status: 'error',
          userPrompt: displayPrompt,
          responseText: lastState.responseText,
          toolCalls: lastState.toolCalls,
          errorMessage: err.message || 'Unknown error',
        };
        await rateLimiter.cancelAndWait();
        await this.sendFinalCard(messageId, errorState, chatId);
      }

      const catchErrorState: CardState = {
        status: 'error',
        userPrompt: displayPrompt,
        responseText: lastState.responseText,
        toolCalls: lastState.toolCalls,
        errorMessage: err.message || 'Unknown error',
      };
      options.onUpdate?.(catchErrorState, effectiveMessageId, true);

      this.emitActivity({
        type: 'task_failed', botName: this.config.name, chatId, userId, prompt: activityPrompt,
        errorMessage: err.message || 'Unknown error', durationMs: Date.now() - startTime, timestamp: Date.now(),
      });

      return {
        success: false,
        responseText: lastState.responseText,
        error: err.message || 'Unknown error',
      };
    } finally {
      clearTimeout(timeoutId);
      if (idleTimerId) clearTimeout(idleTimerId);
      try { executionHandle.finish(); } catch (e) { this.logger.warn({ err: e, chatId }, 'Error finishing execution handle'); }
      // Only delete if this is still our task (a /stop may have cleared it and
      // a newer turn taken the slot) — same guard as executeQuery.
      if (this.runningTasks.get(chatId) === runningTask) {
        this.runningTasks.delete(chatId);
        metrics.setGauge('luckagent_active_tasks', this.runningTasks.size);
        this.processQueue(chatId);
      }
      try { this.outputsManager.cleanup(outputsDir); } catch { /* ignore */ }
    }
  }

  /**
   * Send the final card update with exponential backoff retry.
   * Retries with exponential backoff (2s → 4s → 8s). If all retries fail,
   * sends a plain text fallback so the user at least sees the result.
   */
  private async sendFinalCard(messageId: string, state: CardState, chatId?: string): Promise<void> {
    await sendFinalCardWithRetry({
      sender: this.sender,
      config: this.config,
      logger: this.logger,
      sessionManager: this.sessionManager,
      messageId,
      state: this.enrichWithAgentTeams(state, chatId),
      chatId,
    });
  }

  /**
   * Read and send plan file content to the user when ExitPlanMode is triggered.
   */
  private async sendPlanContent(chatId: string, processor: StreamProcessor, _currentState: CardState): Promise<void> {
    await sendPlanContent({ sender: this.sender, logger: this.logger, chatId, processor });
  }

  /**
   * Send a short text message when a task completes (for long-running tasks).
   * Card updates don't trigger Feishu mobile push notifications, but new messages do.
   * Only sends for tasks that took longer than 10 seconds.
   */
  /**
   * [design-note T] 换新会话编排：判定（纯函数）→ 先取交接 → 清 sessionId → 释放
   * persistent executor → 审计。任何一步出错都返回「不换」，绝不让本回合失败。
   * 群消息入口（executeQuery）与 API/定时任务入口（executeApiTask）共用。
   */
  private async maybeRolloverSession(
    chatId: string,
    session: UserSession,
    engineName: EngineName,
    userId: string | undefined,
    source: 'message' | 'api',
  ): Promise<{ rolledOver: boolean; handoffReminder?: string }> {
    try {
      const decision = decideRollover({
        cwd: session.workingDirectory,
        sessionId: session.sessionId,
        engine: engineName,
        hasActiveGoal: !!session.activeGoal,
        // [design-note X] lead mode keeps the lead's context small; team
        // members reuse one session per agent, so cap theirs too
        contextLimitTokens: isTeamMemberChat(chatId) ? memberRolloverThreshold() : leadRolloverThreshold(this.config.leadTeam),
      });
      this.logger.debug({ chatId, source, ...decision, transcriptPath: undefined }, 'session rollover check');
      if (!decision.rollover) return { rolledOver: false };
      // Team member tasks are self-contained (the task carries its own brief),
      // and the handoff wording is written for user chats — skip it there.
      const handoffReminder = isTeamMemberChat(chatId)
        ? undefined
        : this.buildHandoffReminder(chatId, decision.idleMs ?? 0, decision.reason, decision.contextTokens);
      const previousSessionId = this.sessionManager.rolloverSession(chatId);
      try {
        await this.releaseChatExecutor(chatId, `${decision.reason}-rollover`);
      } catch (err) {
        this.logger.warn({ err, chatId }, 'rollover: failed to release persistent executor');
      }
      const idleHours = Math.round(((decision.idleMs ?? 0) / 3_600_000) * 10) / 10;
      this.logger.info({ chatId, source, previousSessionId, idleHours, reason: decision.reason, contextTokens: decision.contextTokens, handoff: !!handoffReminder }, `session rolled over: ${decision.reason}`);
      this.audit.log({
        event: 'session_rollover',
        botName: this.config.name,
        chatId,
        userId,
        meta: { source, previousSessionId, idleHours, reason: decision.reason, ...(decision.contextTokens !== undefined ? { contextTokens: decision.contextTokens } : {}), handoff: !!handoffReminder },
      });
      return { rolledOver: true, handoffReminder };
    } catch (err) {
      this.logger.warn({ err, chatId, source }, 'session rollover check failed; resuming as usual');
      return { rolledOver: false };
    }
  }

  /**
   * [design-note T] 从 SessionRegistry 取本群最近几轮（只含真正到达 bot 的回合）
   * 渲染成交接块。没有 registry / 没有记录 → undefined（新会话照开，只是不带交接）。
   */
  private buildHandoffReminder(chatId: string, idleMs: number, reason?: string, contextTokens?: number): string | undefined {
    if (!this.sessionRegistry) return undefined;
    try {
      const record = this.sessionRegistry.findByChatId(chatId, this.config.name);
      if (!record) return undefined;
      const turns: HandoffTurn[] = this.sessionRegistry
        .getMessages(record.id)
        .map(m => ({ role: m.role, text: m.text, timestamp: m.timestamp }));
      return renderHandoffReminder({ turns, idleMs, reason, contextTokens });
    } catch (err) {
      this.logger.warn({ err, chatId }, 'rollover: failed to build handoff reminder');
      return undefined;
    }
  }

  /** Record session and messages in the cross-platform registry. */
  private recordSession(chatId: string, prompt: string, responseText: string | undefined, claudeSessionId: string | undefined, costUsd: number | undefined, durationMs: number | undefined): void {
    if (!this.sessionRegistry) return;
    try {
      this.sessionRegistry.createOrUpdate({
        chatId,
        botName: this.config.name,
        claudeSessionId,
        workingDirectory: this.sessionManager.getSession(chatId).workingDirectory,
        prompt,
        responseText,
        costUsd,
        durationMs,
      });
    } catch (err) {
      this.logger.warn({ err, chatId }, 'Failed to record session in registry');
    }
  }

  /**
   * Synchronous teardown of timers / buffers / in-flight tasks, returning the
   * promise for the inherently-async part (persistent executor release). Both
   * {@link destroy} (fire-and-forget) and {@link destroyAsync} (awaited) share
   * this so the cleanup body lives in one place.
   */
  private teardownSync(): Promise<void> {
    for (const [, batch] of this.pendingBatches) {
      clearTimeout(batch.timerId);
    }
    this.pendingBatches.clear();
    for (const [chatId, task] of this.runningTasks) {
      if (task.questionTimeoutId) {
        clearTimeout(task.questionTimeoutId);
      }
      task.executionHandle.finish();
      task.abortController.abort();
      this.logger.info({ chatId }, 'Aborted running task during shutdown');
    }
    this.runningTasks.clear();
    // Abort any in-flight continuation cards too — their executors are
    // about to be torn down by shutdownAll below.
    for (const [chatId, cont] of this.continuationTasks) {
      cont.abortController.abort();
      this.logger.info({ chatId }, 'Aborted continuation task during shutdown');
    }
    this.continuationTasks.clear();
    // Stop the periodic chatId cleanup sweep.
    if (this.chatIdCleanupTimer) {
      clearInterval(this.chatIdCleanupTimer);
      this.chatIdCleanupTimer = undefined;
    }
    // Clear pending spontaneous-activity buffers (each holds a live coalesce
    // timer) so neither the timers nor the accumulated state leak past shutdown.
    for (const [, buf] of this.spontaneousBuffers) {
      clearTimeout(buf.timer);
    }
    this.spontaneousBuffers.clear();
    this.spontaneousSubscribed.clear();
    // Clear any in-flight between-turn question timers + the per-chat card
    // bookkeeping maps that are otherwise only freed on executor-removed.
    for (const [, pending] of this.pendingBetweenTurnQuestions) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
    }
    this.pendingBetweenTurnQuestions.clear();
    this.recentQuestionCard.clear();
    this.exitPlanCardsShown.clear();
    // Scheduled items are persisted as 'waiting' by the scheduler (destroyed
    // first in index.ts) and re-enqueued after restart — just stop their timers.
    for (const q of this.messageQueues.values()) {
      for (const item of q) if (item.kind === 'scheduled' && item.timer) clearTimeout(item.timer);
    }
    this.messageQueues.clear();
    this.sessionManager.destroy();
    // Tear down persistent executors (Stage 2). This is the one inherently
    // async step: registry.shutdownAll awaits clean SDK/PTY process exit and
    // flushes per-executor buffers. Return its promise so an awaiting caller
    // (destroyAsync) can let in-flight teardown finish before the process
    // exits; the legacy sync destroy() fire-and-forgets it.
    if (this.persistentRegistry) {
      return this.persistentRegistry.shutdownAll('bridge-destroy');
    }
    return Promise.resolve();
  }

  /**
   * Synchronous destroy (legacy). Clears all timers/buffers/tasks immediately
   * and kicks off persistent-executor shutdown without awaiting it. Prefer
   * {@link destroyAsync} on the real shutdown path so in-flight executor
   * teardown isn't dropped by a fast process.exit().
   */
  destroy(): void {
    void this.teardownSync();
  }

  /**
   * Async destroy. Runs the same synchronous teardown, then awaits the
   * inherently-async persistent-executor release so callers can guarantee
   * in-flight work is flushed before exiting the process. Idempotent and safe
   * to call in place of {@link destroy}.
   */
  async destroyAsync(): Promise<void> {
    await this.teardownSync();
  }
}

function hasTeamState(teamState: TeamState | undefined): boolean {
  return !!teamState && (teamState.teammates.length > 0 || teamState.tasks.length > 0);
}

function mergeBackgroundEvents(
  existing: BackgroundEvent[] | undefined,
  extra: BackgroundEvent[] | undefined,
): BackgroundEvent[] | undefined {
  if (!extra || extra.length === 0) return existing;
  if (!existing || existing.length === 0) return extra;
  const seen = new Set(existing.map((event) => event.taskId));
  return [...existing, ...extra.filter((event) => !seen.has(event.taskId))];
}
