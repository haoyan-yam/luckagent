import { botSessionSettings } from '../auth-env.js';
/**
 * PTY backend — ptyQuery(): drop-in replacement for the Agent SDK's query().
 *
 * Shaped identically at the call site in persistent-executor.ts:
 *   const stream = ptyQuery({ prompt: this.inputQueue, options: queryOptions });
 *   // stream is async-iterable<SDKMessage> AND has .interrupt()
 *
 * It wires together the three W1/W2 modules:
 *   - PtyClaudeSession  — drives a REAL interactive `claude` process (no -p),
 *     so the turn bills against the Claude Code subscription pool (via
 *     TeamClaude for load balancing) rather than the Agent SDK credit pool.
 *   - JsonlScanner      — tails the session jsonl, yielding raw records.
 *   - messageAdapter    — raw record → SDKMessage (the shape stream-processor
 *     already understands).
 *   - PtyHookBridge     — settings.json command hooks; the Stop hook (or
 *     StopFailure, when an API error ended the turn) fires onTurnComplete,
 *     which we turn into a synthesized terminal `result` SDKMessage
 *     (interactive jsonl has no explicit result line).
 *
 * Concurrency model: one unified AsyncQueue<SDKMessage> (`out`) is the single
 * output channel the caller iterates. Three detached loops feed/drive it:
 *   1. scanner loop  — adapts jsonl records into `out`, tracking usage/session.
 *   2. prompt loop   — consumes the input prompt iterable, typing each user
 *                      message into the TUI (one turn per message).
 *   3. turn-complete — on each Stop-hook fire, after a short drain delay (so
 *                      the scanner flushes the turn's final lines), emit the
 *                      synthesized `result`.
 */

import { randomUUID } from 'node:crypto';
import { openSync, readSync, statSync, closeSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '../executor.js';
import { AsyncQueue } from '../../../utils/async-queue.js';
import type {
  PtyQuery,
  PtyQueryOptions,
  PtyPromptSource,
  PtyUserMessage,
  PtyHookBridge,
  RawJsonlRecord,
  TurnFailure,
} from './contract.js';
import { createPtyClaudeSession } from './pty-session.js';
import { createJsonlScanner } from './jsonl-scanner.js';
import { adaptJsonlRecord, synthesizeResult } from './message-adapter.js';
import { createHookBridge } from './hook-bridge.js';
import {
  MenuBlockedError,
  PROMPT_DELIVERY_TIMEOUT_MS,
  isInterruptRecord,
  isTaskNotification,
  movesTranscript,
  recordTime,
  promptArrivedIntact,
  screenForLog,
  screenShowsBusy,
  submittedPromptText,
} from './prompt-delivery.js';
import { readTuiState } from './screen-state.js';
import { driveInteractiveTool, isAskReviewScreen, isExitPlanMenu, menuScreen, parseAskMenuFromScreen } from './interactive-driver.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How often the ExitPlanMode screen watcher polls the snapshot. */
const EXITPLAN_WATCH_POLL_MS = 250;
/** How long a stop waits for claude to write down the interrupted reply. */
const INTERRUPT_RECORD_WAIT_MS = 1_500;
/** Tail bytes of the jsonl we read to recover the latest ExitPlanMode tool_use. */
const EXITPLAN_JSONL_TAIL = 1024 * 1024;

/**
 * Recover the most recent ExitPlanMode tool_use from a session jsonl by reading
 * its tail and parsing every line — INCLUDING a trailing line with no newline.
 *
 * This is the crux of the "card only appears after /stop" fix: when `claude`
 * calls ExitPlanMode it blocks on the approval menu before flushing the line's
 * terminating newline, so the newline-only jsonl scanner can't see the record.
 * Reading raw bytes lets us recover `{ toolUseId, plan }` while the menu is
 * still on screen, so the bridge can surface the approval card immediately.
 *
 * Returns null if no ExitPlanMode tool_use is present in the tail.
 * Exported for unit tests.
 */
/**
 * The ExitPlanMode menu screen shows the plan file path
 * (`~/.claude/plans/<slug>.md`). claude writes that file BEFORE blocking on the
 * menu, so — unlike the ExitPlanMode tool_use record, whose newline isn't
 * flushed while the menu blocks — the plan body IS readable from disk. Parse the
 * path off the screen tail and read it. Returns '' if not found/readable.
 * Exported for unit tests.
 */
export function readPlanFromScreen(tail: string, homeDir: string = os.homedir()): string {
  // Newer builds shorten the directory: `~/.claude…/<slug>.md`. The path is in
  // the menu's last line, so the last match wins over paths in the plan body.
  const m = [...tail.matchAll(/~?\/?\.cla[^\s/]*\/(?:plans\/)?([A-Za-z0-9._-]+\.md)/g)].at(-1);
  if (!m) return '';
  try {
    return readFileSync(path.join(homeDir, '.claude', 'plans', m[1]), 'utf8');
  } catch {
    return '';
  }
}

export function readLatestExitPlan(
  jsonlPath: string,
  tailBytes: number = EXITPLAN_JSONL_TAIL,
): { toolUseId: string; plan: string } | null {
  let fd: number | undefined;
  try {
    const size = statSync(jsonlPath).size;
    if (size <= 0) return null;
    const start = Math.max(0, size - tailBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fd = openSync(jsonlPath, 'r');
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split('\n');
    // Walk from the end so we return the LATEST ExitPlanMode. The very first
    // element may be a partial record (tail cut mid-line) — JSON.parse fails on
    // it and we skip, which is correct.
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.type !== 'assistant') continue;
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === 'tool_use' && block?.name === 'ExitPlanMode' && block?.id) {
          const plan = typeof block.input?.plan === 'string' ? block.input.plan : '';
          return { toolUseId: block.id, plan };
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Drain delay after a Stop-hook fires before synthesizing the `result`. The
 * scanner polls every ~120ms; this gives it room to read the turn's final
 * assistant line(s) so the `result` is ordered AFTER them. Matches the POC's
 * proven ~500ms settle.
 */
const RESULT_DRAIN_MS = 450;

/**
 * How long a Stop waits for the record of a prompt we are just typing: Enter is
 * pressed 0.8s after the text, the record is read up to ~0.3s later.
 */
const PROMPT_RECORD_WAIT_MS = 1500;

/** Extract a typeable prompt string from an input user message, or null. */
function extractPromptText(m: PtyUserMessage): string | null {
  const content = m.message?.content;
  if (typeof content === 'string') {
    return content.trim() ? content : null;
  }
  if (Array.isArray(content)) {
    const texts = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string);
    if (texts.length > 0) return texts.join('\n');
    // tool_result-only message (e.g. AskUserQuestion answer fallback): cannot
    // be reliably injected via keystrokes in phase 1. See contract phase-2 note.
    return null;
  }
  return null;
}

/** Accumulated per-turn usage pulled off the latest assistant jsonl record. */
interface UsageAccum {
  inputTokens?: number;
  outputTokens?: number;
  /** Real model name from the assistant record's `message.model`. */
  model?: string;
}

export const ptyQuery = (args: {
  prompt: PtyPromptSource;
  options: PtyQueryOptions;
}): PtyQuery => {
  const { prompt, options } = args;
  const { logger } = options;

  // The single output channel the caller iterates.
  const out = new AsyncQueue<SDKMessage>();

  // Hook bridge: owns settings.json + Stop/team-event command hooks.
  const hookBridge: PtyHookBridge = options.hookBridge ?? createHookBridge();

  // Mutable per-run state.
  let sessionId = options.resume ?? '';
  let lastUsage: UsageAccum = {};
  // The model's latest text in this turn. Not part of lastUsage: that is taken
  // when the hook fires, before the turn's last records have been read.
  let replyText = '';
  let disposed = false;
  // True between the moment a prompt arrives and the moment that turn's
  // terminal `result` is emitted (Stop hook). The exit watchdog uses it to
  // decide whether an unexpected claude death orphaned an in-flight turn.
  let turnInFlight = false;
  // Bumped per turn, so a watcher left over from one turn never acts on the next.
  let turnSeq = 0;
  // The turn interrupt() last stopped: its prompt must not be typed any more.
  let stoppedTurn = 0;
  // "[Request interrupted by user]" records seen so far, see interrupt().
  let interruptRecords = 0;
  // Prompts accepted from the caller, waiting to be typed.
  const pending = new AsyncQueue<{ text: string; turn: number }>();
  // Stop hooks carry no turn id, and claude also runs turns of its own (a
  // finished background task wakes it up). While the current prompt is not typed
  // yet, or sits in claude's own queue, a Stop can only belong to earlier work.
  let promptTyped = false;
  let promptQueued = false;
  // Earliest moment the current prompt can have been running: when we typed it,
  // then, once the transcript tells, when claude took it. claude takes a queued
  // prompt ~10ms after the Stop of the work before it, and we may read the two
  // in either order, so a Stop is judged by when it happened, not when we see it.
  let promptStartedAt = 0;
  // The typed prompt we have not yet seen in the transcript (null = none).
  let undelivered: { text: string } | null = null;
  // A /clear-style command moved claude to another transcript file: the
  // delivery check would only see silence, so it is off for this process.
  let transcriptMoved = false;
  let session: ReturnType<typeof createPtyClaudeSession> | null = null;
  let scanner: ReturnType<typeof createJsonlScanner> | null = null;
  // Map the SDK-style systemPrompt ({type:'preset', append}) → --append flag.
  let appendSystemPrompt: string | undefined;
  const sp = options.systemPrompt;
  if (typeof sp === 'string') appendSystemPrompt = sp;
  else if (sp && typeof sp === 'object' && typeof sp.append === 'string') appendSystemPrompt = sp.append;

  // ── Boot: write settings, spawn session, start scanner ───────────────────
  const boot = (async () => {
    const settingsPath = await hookBridge.writeSettings({ ...(options.env?.ANTHROPIC_BASE_URL ? { apiKeyHelper: '' } : {}), ...botSessionSettings(options.env) });

    session = createPtyClaudeSession({
      cwd: options.cwd,
      resume: options.resume,
      model: options.model,
      appendSystemPrompt,
      settingsPath,
      env: options.env,
      pathToClaudeExecutable: options.pathToClaudeExecutable,
      cols: options.cols,
      rows: options.rows,
      logger,
      onExit: handleSessionExit,
    });
    // Always adopt the session's ACTUAL id: when the requested resume
    // transcript was missing, the session started fresh under a new id, and
    // that new id must reach the bridge to replace the stale one.
    sessionId = session.sessionId;
    const resumed = session.resumed ?? Boolean(options.resume);

    scanner = createJsonlScanner({
      jsonlPath: session.jsonlPath,
      logger,
      // Only skip existing lines when we really resumed; a fresh session's
      // transcript starts empty and every line is new.
      startAtEnd: resumed,
    });

    // Stop-hook → synthesize a terminal `result` after a short drain delay.
    hookBridge.onTurnComplete((failure, at = Date.now()) => {
      if (disposed) return;
      if (failure) logger.warn({ sessionId, turnInFlight, ...failure }, 'ptyQuery: API error ended the turn');
      // Typed, but not in the transcript yet: it may still turn out to be queued
      // or started after this Stop. Normally known long before the turn ends.
      if (turnInFlight && promptTyped && undelivered) void settleThenEnd(at, failure);
      else endTurn(at, failure);
    });

    /** Wait until the transcript shows the prompt (or won't), then decide. */
    async function settleThenEnd(at: number, failure?: TurnFailure): Promise<void> {
      const turn = turnSeq;
      const active = () => !disposed && turnInFlight && turnSeq === turn;
      const deadline = Date.now() + PROMPT_RECORD_WAIT_MS;
      while (active() && undelivered && Date.now() < deadline) await sleep(30);
      if (active()) endTurn(at, failure); // else it was stopped meanwhile
    }

    function endTurn(at: number, failure?: TurnFailure): void {
      if (turnInFlight && (!promptTyped || promptQueued || at < promptStartedAt)) {
        logger.info(
          { promptTyped, promptQueued, startedAfterMs: Math.round(promptStartedAt - at) },
          'ptyQuery: Stop hook of earlier work — current turn goes on',
        );
        // In case we are wrong about the queue (its records are read with a
        // delay) and this was our own Stop: don't wait for another one forever.
        // (A prompt not seen yet has watchPromptDelivery looking after it.)
        if (promptTyped && !undelivered) void watchForSilentEnd(turnSeq, failure);
        return;
      }
      const turn = turnSeq;
      // Mark the turn complete IMMEDIATELY (not in the drain timeout below) so
      // the slash-command idle watchdog stands down and never double-emits.
      turnInFlight = false;
      const usage = { ...lastUsage };
      // Reset for the next turn.
      lastUsage = {};
      setTimeout(() => {
        // A new turn started during the drain: this result is not its result.
        if (disposed || turnSeq !== turn) return;
        out.enqueue(turnEndResult(usage, failure));
      }, RESULT_DRAIN_MS);
    }

    // Scanner loop: adapt each raw record into the output channel.
    void runScanner();
    // Prompt loop: type each enqueued user message into the TUI.
    void runPromptLoop();
    // Screen watcher: the SINGLE detector for both interactive menus
    // (AskUserQuestion + ExitPlanMode). The jsonl record's newline isn't
    // flushed until the menu resolves, so a scanner alone surfaces the card too
    // late (only after /stop).
    void runInteractiveMenuWatcher();
  })();

  void runPromptIntake();

  boot.catch((err) => {
    logger.error({ err }, 'ptyQuery: boot failed');
    // Fail (not finish) the stream: the persistent executor must see a crash
    // and go through its restart / respawn budget with backoff — a clean end
    // would make it spawn a fresh claude on every message with no limit.
    void dispose(err instanceof Error ? err : new Error(`claude boot failed: ${String(err)}`));
  });

  /** The `result` for a turn that ran to its end, or that an API error ended. */
  function turnEndResult(usage: UsageAccum, failure?: TurnFailure): SDKMessage {
    const reply = replyText;
    replyText = '';
    const result = synthesizeResult({
      sessionId,
      isError: Boolean(failure),
      // The error text is the last thing claude wrote and took the reply's place
      // on the card: put the model's own words back, the error has its own line.
      resultText: failure ? reply : undefined,
      model: usage.model,
      usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
    });
    if (failure) {
      const reason = failure.message ?? failure.error ?? 'unknown error';
      result.errors = [`Claude 接口报错，这次没有跑完：${reason}\n请稍后重新发送，或发「继续」接着做。`];
    }
    return result;
  }

  // ── Scanner loop ─────────────────────────────────────────────────────────
  async function runScanner(): Promise<void> {
    if (!scanner) return;
    try {
      for await (const rec of scanner) {
        if (disposed) break;
        trackUsage(rec);
        noteDelivery(rec);
        if (!sessionId) {
          const sid = (rec.sessionId ?? rec.session_id) as string | undefined;
          if (sid) sessionId = sid;
        }
        const adapted = adaptJsonlRecord(rec);
        if (!adapted) continue;
        if (Array.isArray(adapted)) {
          for (const m of adapted) out.enqueue(m);
        } else {
          out.enqueue(adapted);
        }
        if (isInterruptRecord(rec)) interruptRecords++;
      }
    } catch (err) {
      logger.warn({ err }, 'ptyQuery: scanner loop ended with error');
    }
  }

  async function handleInteractiveTool(tool: {
    name: string;
    toolUseId: string;
    input: unknown;
  }): Promise<void> {
    if (disposed || !options.onInteractiveTool) return;
    try {
      const response = await options.onInteractiveTool(tool);
      if (!session) await boot;
      if (!session || disposed) {
        // The answer arrived after the session was torn down (e.g. claude died
        // while we awaited the user's reply). The exit watchdog has already
        // synthesized a terminal `result`, so this answer is moot — drop it.
        logger.warn(
          { tool: tool.name, toolUseId: tool.toolUseId, disposed },
          'ptyQuery: interactive answer arrived after session ended — dropping',
        );
        return;
      }
      // "Keep planning" is an Esc: once the menu is gone (the user pressed stop
      // meanwhile) it would interrupt whatever runs now.
      if (tool.name === 'ExitPlanMode' && response.kind === 'cancel' && !isExitPlanMenu(menuScreen(session))) {
        logger.info({ toolUseId: tool.toolUseId }, 'ptyQuery: plan menu is gone — dropping the answer');
        return;
      }
      await driveInteractiveTool({ session, tool, response, logger });

      // "Keep planning" Esc-cancels the ExitPlanMode tool (there is no "No,
      // keep planning" option in claude 2.1.x — only "Tell Claude what to
      // change"). claude marks "[Request interrupted by user for tool use]"
      // and returns to the prompt idle WITHOUT firing the Stop hook, so no
      // terminal `result` is emitted and the bridge would keep this turn
      // "running" forever — queueing the user's follow-up feedback instead of
      // sending it. Synthesize a terminal result to close the turn cleanly
      // (claude stays alive in plan mode; the next message revises the plan).
      if (tool.name === 'ExitPlanMode' && response.kind === 'cancel' && turnInFlight && !disposed) {
        await sleep(500); // let claude's interrupt line land first
        if (turnInFlight && !disposed) {
          logger.info('ptyQuery: keep-planning — synthesizing terminal result to end turn');
          turnInFlight = false;
          const usage = { ...lastUsage };
          lastUsage = {};
          out.enqueue(
            synthesizeResult({
              sessionId,
              model: usage.model,
              usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
            }),
          );
        }
      }
    } catch (err) {
      logger.warn({ err, tool: tool.name }, 'ptyQuery: interactive tool handling failed');
    }
  }

  /**
   * Watch the PTY SCREEN for either blocking interactive menu and surface its
   * Feishu card the moment it renders. BOTH tools are screen-detected because
   * ground-truth capture shows BOTH block before writing their tool_use line to
   * the jsonl — so a scanner-based detector only ever fires after the user gives
   * up (/stop). Both are read from the `screen()` grid, see menuScreen().
   *
   * `armed` gates one hand-off per menu appearance: it flips false once we've
   * fired and re-arms when no menu is on screen for 2 consecutive polls (so a
   * single mid-redraw frame doesn't re-fire).
   */
  async function runInteractiveMenuWatcher(): Promise<void> {
    let armed = true;          // ExitPlanMode: one hand-off per menu appearance
    let absent = 0;            // consecutive polls with no interactive menu
    let lastAskSig: string | null = null; // signature of the AUQ question last surfaced
    let reviewSubmitted = false;           // pressed Enter on the AUQ review screen
    while (!disposed) {
      await sleep(EXITPLAN_WATCH_POLL_MS);
      if (disposed) break;
      if (!session || !options.onInteractiveTool) continue;
      let screen: string;
      try { screen = menuScreen(session); } catch { continue; }

      // AskUserQuestion is read from the CLEAN screen grid (its tool_use isn't in
      // the jsonl while the menu blocks). A multi-question call renders ONE tab
      // at a time and ends on a "Review your answers / Submit answers" screen, so
      // we surface each sub-question as its own card (keyed by a content
      // signature) and press Enter on the review screen to submit.
      const reviewScreen = isAskReviewScreen(screen);
      const ask = parseAskMenuFromScreen(screen) as { questions: Array<Record<string, unknown>> } | null;
      // Checked last: the chat above a question may mention the plan file.
      const planMenu = !reviewScreen && !ask && isExitPlanMenu(screen);

      // AUQ review screen: all sub-questions answered → submit (default is
      // "1. Submit answers"). Press once per review appearance.
      if (reviewScreen) {
        absent = 0;
        if (!reviewSubmitted) {
          reviewSubmitted = true;
          logger.info('ptyQuery: AskUserQuestion review screen — submitting answers (Enter)');
          try { session.sendKeys('\r'); } catch { /* ignore */ }
        }
        continue;
      }
      reviewSubmitted = false;

      if (!planMenu && !ask) {
        // No interactive menu on screen. Re-arm after 2 clean polls. A menu in
        // an in-between state (an answer being typed into it) is still the same.
        if (readTuiState(screen).menuUp) absent = 0;
        else if (++absent >= 2) { armed = true; lastAskSig = null; }
        continue;
      }
      absent = 0;

      if (planMenu) {
        if (!armed) continue;
        armed = false;
        // The ExitPlanMode tool_use line isn't flushed to the jsonl while the
        // menu blocks, so do NOT gate on it. Read the plan body from the on-
        // screen plan file (written before the menu); fall back to the jsonl.
        const fromFile = readPlanFromScreen(screen);
        const fromJsonl = fromFile ? null : readLatestExitPlan(session.jsonlPath);
        const plan = fromFile || fromJsonl?.plan || '';
        const toolUseId = fromJsonl?.toolUseId || `exitplan-screen-${randomUUID()}`;
        logger.info({ toolUseId, planChars: plan.length }, 'ptyQuery: ExitPlanMode menu detected on screen — surfacing approval');
        void handleInteractiveTool({ name: 'ExitPlanMode', toolUseId, input: { plan } });
        continue;
      }

      // AskUserQuestion sub-question. Surface it once; re-surface only when the
      // question CHANGES (the TUI advanced to the next tab after an answer).
      const sig = JSON.stringify(ask!.questions[0] ?? {});
      if (sig === lastAskSig) continue;
      lastAskSig = sig;
      const toolUseId = `askq-screen-${randomUUID()}`;
      logger.info({ toolUseId }, 'ptyQuery: AskUserQuestion menu detected on screen — surfacing question');
      void handleInteractiveTool({ name: 'AskUserQuestion', toolUseId, input: ask });
    }
  }

  /**
   * Pull token usage off an assistant record so synthesizeResult can report it.
   *
   * Context-window occupation = input_tokens + cache_read_input_tokens +
   * cache_creation_input_tokens (matches stream-processor's SDK path). In an
   * interactive session with prompt caching, `input_tokens` alone is just the
   * tiny uncached delta — the conversation history lives in the cache_* fields.
   * Summing only input_tokens produced the bogus "ctx: 33/200k" display.
   * The latest assistant record reflects the most recent API call's full
   * context, so overwriting per-record (not accumulating) is correct.
   */
  function trackUsage(rec: RawJsonlRecord): void {
    if (rec.type !== 'assistant') return;
    const msg = rec.message as Record<string, unknown> | undefined;
    // Text claude wrote itself (API errors): no model call, its zeros are not usage.
    if (msg?.model === '<synthetic>') return;
    if (Array.isArray(msg?.content)) {
      for (const b of msg.content as Array<{ type?: string; text?: string }>) {
        if (b?.type === 'text' && b.text?.trim()) replyText = b.text;
      }
    }
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (!usage) return;
    const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
    const totalInput =
      num(usage.input_tokens) +
      num(usage.cache_read_input_tokens) +
      num(usage.cache_creation_input_tokens);
    const outT = usage.output_tokens as number | undefined;
    if (totalInput > 0) lastUsage.inputTokens = totalInput;
    if (typeof outT === 'number') lastUsage.outputTokens = outT;
    const model = msg?.model as string | undefined;
    if (typeof model === 'string' && model) lastUsage.model = model;
  }

  // ── Prompt intake ────────────────────────────────────────────────────────
  /**
   * A turn starts the moment its prompt ARRIVES, not when we get to type it:
   * the typing loop may still be busy (claude booting, the previous prompt's
   * double-Enter wait), and a stop pressed meanwhile must hit this turn.
   */
  async function runPromptIntake(): Promise<void> {
    try {
      for await (const userMsg of prompt) {
        if (disposed) break;
        const text = extractPromptText(userMsg as PtyUserMessage);
        if (text === null) {
          logger.warn(
            'ptyQuery: skipping non-typeable input message (tool_result/empty) — phase 2',
          );
          continue;
        }
        turnInFlight = true;
        promptTyped = false;
        promptQueued = false;
        replyText = '';
        pending.enqueue({ text, turn: ++turnSeq });
      }
      pending.finish();
    } catch (err) {
      pending.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // ── Prompt loop ──────────────────────────────────────────────────────────
  async function runPromptLoop(): Promise<void> {
    try {
      for await (const { text, turn } of pending) {
        if (!session || disposed) break;
        const isStopped = () => stoppedTurn === turn;
        if (isStopped()) continue; // interrupt() closed the turn
        const isSlash = text.trim().startsWith('/');
        if (movesTranscript(text)) transcriptMoved = true;
        // Arm BEFORE typing: the record lands while typePrompt is still in its
        // double-Enter wait.
        const delivery = isSlash || transcriptMoved ? null : { text };
        undelivered = delivery;
        try {
          await session.typePrompt(text, () => {
            promptTyped = !isStopped();
            promptStartedAt = Date.now();
            return promptTyped;
          });
        } catch (err) {
          if (err instanceof MenuBlockedError) {
            // Stopped meanwhile: interrupt() closed the turn and the menu.
            if (disposed || isStopped() || !turnInFlight || turnSeq !== turn) continue;
            turnInFlight = false;
            undelivered = null;
            out.enqueue({
              ...synthesizeResult({
                sessionId: errorSessionId(),
                isError: true,
                model: lastUsage.model,
                usage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens },
              }),
              errors: ['Claude 停在一个需要选择的界面上，这条消息没有送进去。已尝试关闭该界面，请重新发送一次。'],
            });
            // A resend cannot overtake this: this loop types it, after we return.
            await session.interrupt();
            continue;
          }
          // typePrompt failed (blocked boot dialog, claude died mid-type …).
          // Close the turn with the cause instead of leaving it to the stream
          // ending silently.
          if (turnInFlight && !disposed) {
            turnInFlight = false;
            out.enqueue(
              synthesizeResult({
                sessionId: errorSessionId(),
                isError: true,
                resultText: err instanceof Error ? err.message : String(err),
                model: lastUsage.model,
                usage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens },
              }),
            );
          }
          throw err;
        }
        if (isStopped()) continue;
        // Client-side slash commands (/effort, /model, /status, …) change a
        // setting WITHOUT a model turn → no assistant record, no Stop hook, so
        // no `result` would ever be synthesized and the caller's turn hangs.
        // Watch for the TUI returning to idle without running the model and
        // synthesize a `result` ourselves. Custom-skill slash commands that DO
        // invoke the model show the "esc to interrupt" affordance → the watchdog
        // stands down and the normal Stop-hook path completes the turn.
        if (isSlash) void watchForSilentEnd(turn);
        else if (delivery) void watchPromptDelivery(delivery);
      }
    } catch (err) {
      logger.warn({ err }, 'ptyQuery: prompt loop ended with error');
      // Couldn't drive the session (claude died mid-type, a dialog blocked the
      // input …): end the stream as a crash so the executor restarts it.
      await dispose(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    // Prompt source finished (executor shutting down) → clean teardown.
    await dispose();
  }

  // ── Prompt delivery watchdog ───────────────────────────────────────────────
  /** Clear the pending delivery once its prompt shows up in the transcript. */
  function noteDelivery(rec: RawJsonlRecord): void {
    if (rec.type === 'queue-operation') {
      // Typed while claude was busy: 'enqueue' now, 'remove' / 'dequeue' once it
      // is handed to the model (in the running turn, or in one of its own).
      // Notifications of background tasks share the queue; a prompt goes first.
      if (rec.operation === 'enqueue') {
        promptQueued ||= submittedPromptText(rec) !== null;
      } else if (promptQueued && !isTaskNotification(rec.content)) {
        promptQueued = false;
        promptStartedAt = recordTime(rec);
      }
    }
    if (!undelivered) return;
    const received = submittedPromptText(rec);
    if (received === null) return;
    const { text } = undelivered;
    undelivered = null;
    if (!promptQueued) promptStartedAt = recordTime(rec);
    if (!promptArrivedIntact(text, received)) {
      // The turn runs, but on a damaged prompt (typically its start was eaten).
      logger.warn(
        { sessionId, typedLen: text.length, receivedLen: received.length, receivedHead: received.slice(0, 80) },
        'ptyQuery: prompt reached the session incomplete',
      );
    }
  }

  /**
   * Close the turn with an error when the prompt never reached the session.
   * Without this nothing ends the turn (no model run → no Stop hook) and the
   * chat stays "running" until the 1h idle timeout.
   */
  async function watchPromptDelivery(delivery: { text: string }): Promise<void> {
    const timeoutMs = options.promptDeliveryTimeoutMs ?? PROMPT_DELIVERY_TIMEOUT_MS;
    const stillLost = () => !disposed && turnInFlight && undelivered === delivery;
    let quietSince = Date.now();
    while (stillLost()) {
      await sleep(Math.min(250, timeoutMs));
      if (!stillLost() || !session) return;
      let screen = '';
      try { screen = session.screen(); } catch { /* best-effort */ }
      // Compacting / running: the prompt may be queued behind it — keep waiting.
      if (screenShowsBusy(screen)) { quietSince = Date.now(); continue; }
      if (Date.now() - quietSince < timeoutMs) continue;

      turnInFlight = false;
      undelivered = null;
      logger.error(
        { sessionId, len: delivery.text.length, timeoutMs, screen: screenForLog(screen) },
        'ptyQuery: prompt never reached the session — failing the turn',
      );
      // Clear whatever is left in the input box / dialog BEFORE ending the turn,
      // so a resend is not typed on top of it.
      try { await session.interrupt(); } catch { /* best-effort */ }
      if (disposed) return;
      out.enqueue({
        ...synthesizeResult({
          sessionId: errorSessionId(),
          isError: true,
          model: lastUsage.model,
          usage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens },
        }),
        errors: ['这条消息没有送进 Claude，没有开始处理。请重新发送一次。'],
      });
      return;
    }
  }

  // ── Silent-end watchdog ────────────────────────────────────────────────────
  /**
   * How long the TUI must sit without running before such a turn counts as
   * finished. Covers both the gap before a model turn starts and the gap
   * between the model stopping and its Stop hook firing.
   */
  const SLASH_QUIET_MS = options.slashQuietMs ?? 6_000;

  /**
   * Close a turn whose end no Stop hook tells us. Mostly slash commands:
   *   - client-side commands (/effort, /cost …) run no model at all;
   *   - /compact runs the model ("esc to interrupt" shows) but ends silently.
   * Skill commands that run a normal turn do fire Stop, which ends the turn
   * (turnInFlight = false) and stands this watcher down.
   */
  async function watchForSilentEnd(turn: number, failure?: TurnFailure): Promise<void> {
    const active = () => !disposed && turnInFlight && turnSeq === turn;
    let sawRunning = false;
    let quietSince = Date.now();
    while (active()) {
      // The live screen, not the output log: the log still holds the previous
      // turn's "esc to interrupt", which made us stand down and hang the turn.
      const state = readTuiState(session?.screen() ?? '');
      // Once the model ran, a missing input box means it is asking something
      // (menu) — that is still the same turn.
      if (state.running || (sawRunning && !state.hasInputBox)) {
        sawRunning ||= state.running;
        quietSince = Date.now();
      } else if (Date.now() - quietSince > SLASH_QUIET_MS) {
        turnInFlight = false;
        // /cost, /help … leave a panel open that would swallow the next prompt.
        if (!state.hasInputBox) session?.sendKeys('\x1b');
        logger.info({ sawRunning }, 'ptyQuery: turn ended without a Stop hook — synthesizing result');
        out.enqueue(turnEndResult(lastUsage, failure));
        return;
      }
      await sleep(Math.min(300, SLASH_QUIET_MS));
    }
  }

  /**
   * Session id to report on an ERROR result. If claude died before ever
   * writing its transcript (e.g. exited on a boot dialog), the id is
   * unresumable — reporting it would get it persisted and make every later
   * `--resume` fail with "No conversation found". Report '' instead so the
   * bridge keeps whatever (valid) id it had.
   */
  function errorSessionId(): string {
    if (!session || !sessionId) return sessionId;
    try {
      return existsSync(session.jsonlPath) ? sessionId : '';
    } catch {
      return sessionId;
    }
  }

  // ── Exit watchdog ──────────────────────────────────────────────────────────
  /**
   * The claude PTY process exited. If we initiated the teardown (`disposed`),
   * this is the normal path and dispose() already finished `out`. Otherwise the
   * process died unexpectedly (crash, killed/cancelled menu, OOM). If a turn was
   * still in flight — e.g. claude blocked on an AskUserQuestion menu and we were
   * awaiting the user's Feishu reply when the process died — no Stop hook will
   * ever fire, so we MUST synthesize a terminal `result` ourselves. Without it
   * the caller's `for await` never sees a turn end and the executor wedges.
   */
  function handleSessionExit(info: { exitCode: number; signal?: number }): void {
    if (disposed) return; // normal teardown via dispose()
    // Attach the final TUI screen so the log shows WHAT claude was displaying
    // when it died (onboarding/login screens, error text, update prompts …).
    let screenTail = '';
    try {
      screenTail = (session?.screen() ?? '').split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-14).join('\n').slice(-1200);
    } catch { /* best-effort */ }
    logger.warn({ ...info, turnInFlight, screenTail }, 'ptyQuery: claude exited unexpectedly');
    if (turnInFlight) {
      turnInFlight = false;
      out.enqueue(
        synthesizeResult({
          sessionId: errorSessionId(),
          isError: true,
          resultText: 'claude process exited before the turn completed',
          model: lastUsage.model,
          usage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens },
        }),
      );
    }
    // The session is gone; no further turns can run on it. Tear down and end
    // the stream WITH an error (after the synthetic result above is drained),
    // so the executor treats this as a crash: restart with resume, within its
    // restart budget, instead of a silent "stream ended cleanly".
    const why = info.signal ? `signal ${info.signal}` : `exit code ${info.exitCode}`;
    void dispose(new Error(`claude process exited unexpectedly (${why})`));
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────
  async function interrupt(): Promise<void> {
    if (!session) {
      // Boot may still be in flight; wait briefly then try.
      try {
        await Promise.race([boot, sleep(2000)]);
      } catch {
        /* ignore */
      }
    }
    // Let the intake accept a prompt enqueued just before this call, so it is the
    // turn we stop rather than one that starts behind our back.
    await new Promise<void>((r) => setImmediate(r));
    const turn = turnInFlight ? turnSeq : null;
    if (turn !== null) {
      stoppedTurn = turn;
      undelivered = null; // stopped, not lost: no delivery error for it
    }
    const recordsBefore = interruptRecords;
    if (session) await session.interrupt();
    // claude writes the half-finished reply only after the interrupt, followed
    // by "[Request interrupted by user]". Wait for that before ending the turn:
    // once it is over, the late text would show up in the next reply or as a
    // card of its own. Capped, because an interrupt that hit before the model
    // started leaves no such record.
    const deadline = Date.now() + INTERRUPT_RECORD_WAIT_MS;
    while (
      promptTyped && !transcriptMoved && interruptRecords === recordsBefore &&
      turnInFlight && turnSeq === turn && !disposed && Date.now() < deadline
    ) {
      await sleep(30);
    }
    // ESC + Ctrl-C cancels the in-flight model turn but, unlike a clean turn
    // end, fires NO Stop hook — and unlike a crash, the process stays alive, so
    // handleSessionExit never runs either. That means NO terminal `result` would
    // ever be synthesized for an interrupted turn. The persistent executor's
    // abort() awaits a drainPromise that only resolves when consumeLoop sees a
    // `result`; without one, activeTurn is never cleared and the NEXT user
    // message wedges with "turn <id> is in flight" (blank reply in Feishu).
    // Synthesize the terminal result here, guarded by turnInFlight so we never
    // double-emit against the Stop-hook path (mirrors handleSessionExit), and by
    // `turn` so a turn that began while we were interrupting is left alone.
    if (turnInFlight && turnSeq === turn && !disposed) {
      turnInFlight = false;
      logger.info('ptyQuery: turn interrupted — synthesizing terminal result');
      out.enqueue(
        synthesizeResult({
          sessionId,
          isError: true,
          resultText: 'turn interrupted',
          model: lastUsage.model,
          usage: { inputTokens: lastUsage.inputTokens, outputTokens: lastUsage.outputTokens },
        }),
      );
    }
  }

  /**
   * Tear everything down and end the output stream. With `failure` the
   * stream ends by throwing it (an unexpected death); without, it ends
   * cleanly (we were asked to stop).
   */
  async function dispose(failure?: Error): Promise<void> {
    if (disposed) return;
    disposed = true;
    try {
      scanner?.stop();
    } catch {
      /* ignore */
    }
    try {
      await hookBridge.dispose();
    } catch {
      /* ignore */
    }
    try {
      await session?.dispose();
    } catch {
      /* ignore */
    }
    if (failure) out.fail(failure);
    else out.finish();
  }

  // ── The drop-in PtyQuery ─────────────────────────────────────────────────
  const query: PtyQuery = {
    [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
    interrupt,
    dispose: () => dispose(),
  };
  return query;
};
