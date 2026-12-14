/**
 * PtyClaudeSession — drives a REAL interactive `claude` TUI process via node-pty.
 *
 * Owns: process spawn, lifecycle, keystroke input, readiness detection, jsonl path.
 * Does NOT own: jsonl reading, message adapting, hooks.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
// @xterm/headless is CommonJS — import the default and destructure.
import xterm from '@xterm/headless';
const { Terminal } = xterm;
type XtermTerminal = InstanceType<typeof Terminal>;
import type { Logger } from '../../../utils/logger.js';
import { claudeProjectsDir } from '../session-lister.js';
import { MenuBlockedError, screenForLog } from './prompt-delivery.js';
import { RESUME_FULL, readTuiState, resumeMenuFocus, type TuiState } from './screen-state.js';
import type {
  PtyClaudeSession as IPtyClaudeSession,
  PtyClaudeSessionOptions,
} from './contract.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Env vars that tie a process to an enclosing Claude Code session. Stripped
 * from the PTY child:
 *  - CLAUDE_CODE_ENTRYPOINT / CLAUDECODE: a PTY session is INTERACTIVE by
 *    definition. The parent (luckagent) runs under the Agent SDK, so its env
 *    carries CLAUDE_CODE_ENTRYPOINT=sdk-cli / CLAUDECODE; the spawned `claude`
 *    must use the interactive entrypoint marker — that marker is what selects
 *    the Claude Code SUBSCRIPTION billing pool (vs the Agent-SDK credit pool)
 *    post June-2026.
 *  - the parent-session markers below: when pm2 (and so the bridge) was
 *    started from inside a Claude Code session, its env keeps that session's
 *    id / child-session flags forever. The spawned `claude` then registers as
 *    a CHILD of that (long-dead) session and writes no transcript under
 *    ~/.claude/projects/<cwd>/, so the jsonl scanner sees nothing and every
 *    turn completes with an empty reply (observed live 2026-12-04).
 * ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN are deliberately KEPT so traffic
 * still routes through TeamClaude for Max-account load balancing.
 */
const PARENT_SESSION_ENV_KEYS = [
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
];
const PARENT_SESSION_ENV_PREFIXES = ['CLAUDE_CODE_CHILD_', 'CLAUDE_CODE_MESSAGING_'];

function isParentSessionEnvKey(key: string): boolean {
  return PARENT_SESSION_ENV_KEYS.includes(key)
    || PARENT_SESSION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Child env for the PTY `claude`: inherited env + caller overrides, minus parent-session markers. */
export function buildPtyChildEnv(
  base: NodeJS.ProcessEnv,
  overrides?: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !isParentSessionEnvKey(k)) env[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined && !isParentSessionEnvKey(k)) env[k] = v;
    }
  }
  return env;
}

/** Max bytes kept in the PTY output ring buffer. */
const RING_CAP = 64 * 1024;

class PtyClaudeSessionImpl implements IPtyClaudeSession {
  readonly sessionId: string;
  readonly resumed: boolean;
  readonly jsonlPath: string;

  private term: IPty | null = null;
  /** Resolves when the current claude process has exited. */
  private exited: Promise<void> = Promise.resolve();
  private markExited: () => void = () => {};
  private ring = '';
  /**
   * Headless terminal emulator fed the SAME PTY bytes as `ring`. Unlike the
   * append-log `ring`, this maintains the true SCREEN GRID (cursor moves
   * resolved, no duplicated/glued frames), so `screen()` can be parsed reliably
   * for structured menus (the AskUserQuestion question/options/checkboxes). The
   * raw `ring`/`snapshot()` is kept for the existing substring-based detectors.
   */
  private vt: XtermTerminal;
  private readonly cols: number;
  private readonly rows: number;
  private readyPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly log: Logger;
  private readonly opts: PtyClaudeSessionOptions;

  constructor(opts: PtyClaudeSessionOptions) {
    this.opts = opts;
    this.log = opts.logger;
    this.cols = opts.cols ?? 120;
    this.rows = opts.rows ?? 40;
    this.vt = new Terminal({ cols: this.cols, rows: this.rows, allowProposedApi: true });

    // Compute jsonl paths under ~/.claude/projects/<sanitized-cwd>/ using
    // Claude Code's exact naming rule (claudeProjectsDir) — any mismatch
    // (relative cwd, '.', spaces, '_', CJK, symlinks) makes the scanner tail a
    // file that never exists and the Feishu card renders blank.
    const projectsDir = claudeProjectsDir(opts.cwd);

    // Session id: adopt resume id or self-generate. A resume id whose
    // transcript was never written (claude died at boot, after the bridge had
    // already persisted our self-generated id) makes `claude --resume` exit 1
    // with "No conversation found" on EVERY later turn — the chat is wedged
    // until /reset. Start a fresh session instead; the new id flows back to the
    // bridge with the next result and replaces the bad one.
    let resume = opts.resume;
    if (resume && !fs.existsSync(path.join(projectsDir, `${resume}.jsonl`))) {
      this.log.warn({ resume, projectsDir }, 'pty-session: resume transcript missing — starting a fresh session');
      resume = undefined;
    }
    this.resumed = Boolean(resume);
    this.sessionId = resume ?? randomUUID();
    this.jsonlPath = path.join(projectsDir, `${this.sessionId}.jsonl`);

    this.spawn();
  }

  /**
   * Pre-accept the per-folder trust dialog for `cwd` in ~/.claude.json.
   *
   * On the FIRST interactive run in a directory, `claude` shows a blocking
   * "Is this a project you trust?" prompt — even under
   * --dangerously-skip-permissions. That dialog renders a `❯` menu pointer,
   * which fools waitForReady()'s input-box detector: we then "type" the
   * prompt into the menu and the session is corrupted. luckagent uses a fresh
   * per-chat working directory, so EVERY new chat's first turn would hit
   * this. Seeding `projects[cwd].hasTrustDialogAccepted = true` (exactly how
   * claude records an accepted dialog) suppresses it entirely.
   *
   * Best-effort + targeted: we read-modify-write only the single nested flag
   * so we don't clobber the rest of the file. Failures are logged, not fatal.
   */
  private ensureFolderTrusted(cwd: string): void {
    const cfgPath = path.join(os.homedir(), '.claude.json');
    try {
      let cfg: Record<string, any> = {};
      const fileExists = fs.existsSync(cfgPath);
      try {
        if (fileExists) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      } catch (err) {
        // An EXISTING but unparseable ~/.claude.json must never be rewritten
        // from {} — that would clobber login/onboarding state. Skip seeding.
        this.log.warn({ err, cfgPath }, 'pty-session: ~/.claude.json exists but is unreadable — NOT seeding (would clobber it)');
        return;
      }
      if (!cfg.projects || typeof cfg.projects !== 'object') cfg.projects = {};
      // claude keys projects by the directory it actually runs in, i.e. the
      // symlink-resolved path (/tmp/x → /private/tmp/x on macOS). Seed both.
      const keys = new Set([cwd]);
      try { keys.add(fs.realpathSync(cwd)); } catch { /* cwd may not exist yet */ }
      const entries = [...keys].map((k) => (cfg.projects[k] && typeof cfg.projects[k] === 'object')
        ? cfg.projects[k]
        : (cfg.projects[k] = {}));
      // Two one-time dialogs would otherwise wedge a headless PTY on a fresh
      // machine: the per-folder trust prompt AND the --dangerously-skip-
      // permissions acceptance screen ("WARNING: Bypass Permissions mode",
      // default = "No, exit" — a fresh Mac mini died there in the field).
      // Both are plain flags in ~/.claude.json; pre-seed them exactly as an
      // interactive acceptance would.
      const trustDone = entries.every((e) => e.hasTrustDialogAccepted === true);
      const bypassDone = cfg.bypassPermissionsModeAccepted === true;
      if (trustDone && bypassDone) return; // nothing to seed
      for (const e of entries) e.hasTrustDialogAccepted = true;
      cfg.bypassPermissionsModeAccepted = true;
      writeFileAtomic(cfgPath, JSON.stringify(cfg, null, 2));
      let verified = false;
      try {
        verified = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).bypassPermissionsModeAccepted === true;
      } catch { /* verified stays false */ }
      this.log.info(
        { cwd, cfgPath, seededTrust: !trustDone, seededBypass: !bypassDone, readBackOk: verified, bytes: fs.statSync(cfgPath).size },
        'pty-session: pre-accepted trust/bypass flags in ~/.claude.json',
      );
    } catch (err) {
      this.log.warn({ err, cwd }, 'pty-session: failed to pre-accept folder trust (may hit trust dialog)');
    }
  }

  private spawn(): void {
    const { opts } = this;
    this.ensureFolderTrusted(opts.cwd);
    const args: string[] = [];

    if (this.resumed) {
      args.push('--resume', this.sessionId);
    } else {
      args.push('--session-id', this.sessionId);
    }

    args.push('--settings', opts.settingsPath);
    args.push('--dangerously-skip-permissions');

    if (opts.appendSystemPrompt) {
      args.push('--append-system-prompt', opts.appendSystemPrompt);
    }
    if (opts.model) {
      args.push('--model', opts.model);
    }

    const env = buildPtyChildEnv(process.env, opts.env);

    const claudePath = opts.pathToClaudeExecutable ?? 'claude';
    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 40;

    // Spawn with the SAME absolute cwd used to derive jsonlPath, so claude's
    // own jsonl-dir derivation matches ours regardless of luckagent's process cwd.
    const spawnCwd = path.resolve(opts.cwd);
    this.log.info({ sessionId: this.sessionId, claudePath, args, cwd: spawnCwd }, 'pty-session: spawning claude');

    try {
      this.term = pty.spawn(claudePath, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: spawnCwd,
        env,
      });
    } catch (err: any) {
      // posix_spawnp gives no context — attach the exact file we tried so a
      // bad resolution (broken symlink, PM2-PATH-only hit) is one log away.
      throw new Error(
        `pty spawn failed for "${claudePath}" (cwd ${spawnCwd}): ${err?.message || err}. ` +
        'Check the path exists and is executable; override with CLAUDE_EXECUTABLE_PATH in .env if needed.',
        { cause: err },
      );
    }

    this.term.onData((data: string) => {
      this.ring += data;
      if (this.ring.length > RING_CAP) {
        this.ring = this.ring.slice(-RING_CAP);
      }
      // Feed the same bytes to the headless screen emulator (best-effort).
      try { this.vt.write(data); } catch { /* ignore parser hiccups */ }
    });

    this.exited = new Promise<void>((resolve) => { this.markExited = resolve; });
    this.term.onExit(({ exitCode, signal }) => {
      this.markExited();
      this.log.info({ exitCode, signal }, 'pty-session: claude process exited');
      try {
        this.opts.onExit?.({ exitCode, signal });
      } catch (err) {
        this.log.warn({ err }, 'pty-session: onExit callback threw');
      }
    });
  }

  ready(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this.waitForReady();
    return this.readyPromise;
  }

  private async waitForReady(): Promise<void> {
    const TIMEOUT = 30_000;
    const POLL = 150;
    const SETTLE = 2500;
    const start = Date.now();

    while (Date.now() - start < TIMEOUT) {
      if (/❯/.test(this.ring)) {
        this.log.info('pty-session: TUI input box detected, settling...');
        await sleep(SETTLE);
        return;
      }
      await sleep(POLL);
    }

    throw new Error(
      `pty-session: timeout (${TIMEOUT}ms) waiting for TUI input box (❯). ` +
        `Last 500 chars: ${this.ring.slice(-500)}`,
    );
  }

  async typePrompt(text: string, shouldType?: () => boolean): Promise<void> {
    await this.ready(); // boot: wait for the TUI to first come up
    // Per-call readiness: ready() is memoized after boot, so on its own it would
    // let us type the INSTANT a turn is requested — even while claude is still
    // mid-interrupt. That's the "no response" bug: after a keep-planning Esc
    // (ExitPlanMode cancel) claude is briefly settling the interrupt and is NOT
    // at a clean input box; keystrokes typed then are dropped and the prompt is
    // never submitted. Wait for the TUI to actually return to an idle input box
    // before typing (best-effort: proceeds after a timeout so a session never
    // wedges on a missed heuristic).
    await this.waitForIdleInput();
    if (!this.term || this.disposed) {
      throw new Error('pty-session: cannot type — session disposed');
    }
    if (shouldType && !shouldType()) {
      this.log.info('pty-session: turn was stopped before typing — prompt dropped');
      return;
    }

    text = sanitizePtyPrompt(text);
    this.log.info({ len: text.length }, 'pty-session: typing prompt');

    // Type char-by-char into the PTY (interactive input). claude can exit
    // mid-loop (e.g. died on an onboarding screen) — fail with context, not
    // a null-deref TypeError.
    for (const ch of text) {
      if (!this.term || this.disposed) {
        throw new Error('pty-session: claude exited while the prompt was being typed');
      }
      this.term.write(ch);
    }

    await sleep(800);
    if (!this.term || this.disposed) {
      throw new Error('pty-session: claude exited before the prompt could be submitted');
    }
    this.term.write('\r');
    await sleep(1500);
    if (!this.term || this.disposed) return; // submitted; claude may have exited already
    // Double-Enter safeguard: the TUI sometimes needs a second Enter to submit.
    // Not into a menu: a fast turn may already be asking the user something, and
    // Enter would pick the first option for them.
    if (readTuiState(this.screen()).menuUp) return;
    this.term.write('\r');
  }

  /**
   * Wait until the TUI is at an IDLE input box, ready to accept a new prompt.
   *
   * Judged on the current screen grid (see screen-state.ts): the input box is
   * shown, the model is not generating, and no blocking menu is up (menus are
   * driven separately; never type a prompt into one).
   * We require the idle state to hold across a couple polls so a single
   * mid-redraw frame doesn't trip us, and cap the wait so a missed heuristic
   * degrades to typing anyway rather than wedging the turn. The exception is a
   * menu that stays up: typing would pick one of its options, so we throw.
   */
  private async waitForIdleInput(): Promise<void> {
    const TIMEOUT = 15_000;
    const POLL = 200;
    const STABLE_MS = 700;
    let deadline = Date.now() + TIMEOUT;
    let idleSince = 0;
    let bypassAnswered = false;
    let resumeAnswered = false;
    let seen: TuiState = { hasInputBox: false, running: false, menuUp: false };
    while (Date.now() < deadline) {
      const screen = this.screen();
      const sq = screen.toLowerCase().replace(/\s+/g, '');
      seen = readTuiState(screen);
      // One-time acceptance screens can still appear if the pre-seeded
      // ~/.claude.json flag got clobbered (e.g. a concurrently-open
      // interactive claude rewriting its config — seen in the field).
      // Recognize the bypass-permissions disclaimer and accept it ourselves.
      // Since claude 2.1.29x the menu is index-less with focus on "No, exit",
      // so a blind digit + Enter EXITS claude: only press Enter once the screen
      // confirms the pointer sits on "Yes, I accept".
      if (!bypassAnswered && !seen.hasInputBox && sq.includes('bypasspermissionsmode') && sq.includes('yes,iaccept')) {
        bypassAnswered = true;
        idleSince = 0;
        this.log.warn('pty-session: bypass-permissions dialog detected despite seeding — selecting "Yes, I accept"');
        const focus = await this.focusBypassAccept();
        if (focus === 'focused') {
          this.term?.write('\r');
          await sleep(600);
        } else if (focus === 'failed') {
          // Esc and Enter both mean "No, exit" here, and typing the prompt into
          // the menu would end the same way — fail the turn with a clear cause
          // instead of timing out into a dead process.
          this.log.error(
            { screen: this.screen().slice(-800) },
            'pty-session: could not focus "Yes, I accept" — NOT pressing Enter (it would pick "No, exit")',
          );
          throw new Error(
            'pty-session: claude is blocked on the Bypass Permissions disclaimer and it could not be auto-accepted. ' +
              'Add "skipDangerousModePermissionPrompt": true to ~/.claude/settings.json (or run claude ' +
              '--dangerously-skip-permissions once interactively and accept), then retry.',
          );
        }
        // 'gone': the key itself resolved the menu (legacy digit-select).
        continue;
      }
      // Resuming an old, large session: keep the whole conversation.
      if (!resumeAnswered && resumeMenuFocus(screen)) {
        resumeAnswered = true;
        idleSince = 0;
        const answered = await this.answerResumeMenu();
        this.log.info({ sessionId: this.sessionId, answered }, 'pty-session: resume menu — choosing "Resume full session as-is"');
        // Loading the full session takes a moment: start the wait afresh.
        if (answered) deadline = Date.now() + TIMEOUT;
        continue;
      }
      if (seen.hasInputBox && !seen.running && !seen.menuUp) {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= STABLE_MS) return;
      } else {
        idleSince = 0;
      }
      await sleep(POLL);
    }
    // Log what claude was showing: this is the only evidence of WHY the input
    // box was not idle, and the typed prompt may be about to vanish into it.
    const details = { sessionId: this.sessionId, resumed: this.resumed, ...seen, screen: screenForLog(this.screen()) };
    if (seen.menuUp) {
      this.log.error(details, 'pty-session: a menu is blocking the input box — prompt not typed');
      throw new MenuBlockedError('pty-session: a menu is blocking the input box');
    }
    this.log.warn(details, 'pty-session: idle-input wait timed out — typing anyway');
  }

  /**
   * Pick "Resume full session as-is". Enter is pressed only once the screen
   * shows the pointer on that option, and digits are never used: "Don't ask
   * again" sits right next to it and changes the user's global claude config.
   * Returns false when the pointer could not be put there (nothing confirmed).
   */
  private async answerResumeMenu(): Promise<boolean> {
    let focused = resumeMenuFocus(this.screen());
    // One ↓ is enough today; two reach it from any of the three options.
    for (let presses = 0; focused !== null && presses <= 2; presses++) {
      if (!this.term || this.disposed) return false;
      if (focused.startsWith(RESUME_FULL)) {
        this.term.write('\r');
        await sleep(600);
        return true;
      }
      this.term.write('\x1b[B');
      // See the pointer move before the next key: with a ↓ still on its way, the
      // screen lags behind and Enter would land one option further down.
      const before: string = focused;
      for (let i = 0; i < 20 && (focused === before || focused === null); i++) {
        await sleep(150);
        focused = resumeMenuFocus(this.screen()); // null: gone, or mid-redraw
      }
      if (focused === before) return false;
    }
    return false;
  }

  /**
   * Move the bypass-disclaimer menu pointer onto "Yes, I accept". Tries ↓
   * first (works for both indexed and index-less menus), then the legacy "2"
   * digit. Returns:
   *   - 'focused' — the screen shows `❯` on "Yes, I accept"; caller presses Enter.
   *   - 'gone'    — the dialog vanished after a key (a digit-select build that
   *                 confirms immediately); nothing left to press.
   *   - 'failed'  — pointer could not be confirmed; caller must NOT press Enter.
   */
  private async focusBypassAccept(): Promise<'focused' | 'gone' | 'failed'> {
    const onAccept = () => /❯\s*(?:\d\.\s*)?Yes, I accept/.test(this.screen());
    const dialogShown = () => this.screen().includes('Yes, I accept');
    // The ring (detector) can run ahead of the headless screen grid; wait for
    // the grid to show the dialog so "gone" below can't be a false positive.
    for (let i = 0; i < 10 && !dialogShown(); i++) await sleep(150);
    if (!dialogShown()) return 'failed';
    if (onAccept()) return 'focused';
    for (const key of ['\x1b[B', '2']) {
      if (!this.term || this.disposed) return 'failed';
      this.term.write(key);
      for (let i = 0; i < 8; i++) {
        await sleep(150);
        if (onAccept()) return 'focused';
        if (!dialogShown()) return 'gone';
      }
    }
    return 'failed';
  }

  async interrupt(): Promise<void> {
    if (!this.term || this.disposed) return;
    this.log.info('pty-session: sending interrupt (ESC + Ctrl-C)');
    this.term.write('\x1b');
    await sleep(100);
    this.term.write('\x03');
    await sleep(100);
  }

  /**
   * Write raw bytes to the PTY without any prompt-submit framing. Used by the
   * interactive-tool keystroke layer to drive native TUI menus (AskUserQuestion
   * / ExitPlanMode): digit selects, arrow keys navigate, `\r` confirms. Unlike
   * typePrompt(), this does NOT wait/double-Enter — the caller composes the
   * exact key sequence.
   */
  sendKeys(data: string): void {
    if (!this.term || this.disposed) return;
    this.term.write(data);
  }

  /**
   * Return an ANSI-stripped snapshot of the recent PTY output ring. The
   * keystroke layer parses this to detect a rendered menu and (for the dynamic
   * ExitPlanMode menu) locate which numbered option to press. Control bytes and
   * SGR/cursor/OSC escapes are removed so simple text regexes work.
   */
  snapshot(): string {
    /* eslint-disable no-control-regex -- stripping ANSI/control bytes from PTY output is intentional here */
    return this.ring
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/\x1b[()][AB0]/g, '')
      .replace(/\x1b\][^\x07]*\x07/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
    /* eslint-enable no-control-regex */
  }

  /**
   * Return the CURRENT terminal SCREEN as clean text rows (the visible
   * viewport), reconstructed from the headless emulator. Cursor positioning is
   * resolved into a proper grid, so menu structure — the AskUserQuestion
   * question, numbered options, `[ ]` checkboxes, and tab bar — reads back
   * exactly as displayed, with no append-log duplication or glued spacing.
   * Trailing blank lines are trimmed.
   */
  screen(): string {
    try {
      const buf = this.vt.buffer.active;
      const rows: string[] = [];
      for (let y = buf.baseY; y < buf.baseY + this.rows; y++) {
        const line = buf.getLine(y);
        rows.push(line ? line.translateToString(true) : '');
      }
      return rows.join('\n').replace(/\s+$/, '');
    } catch {
      return '';
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.term) return;

    this.log.info('pty-session: disposing');
    const term = this.term;
    const waitExit = (ms: number) => Promise.race([this.exited.then(() => true), sleep(ms).then(() => false)]);
    try { term.write('\x03'); } catch { /* already gone */ }
    if (!(await waitExit(300))) {
      try { term.kill(); } catch { /* already gone */ } // SIGHUP
      // Confirm it is really gone: a claude that ignores SIGHUP would live on
      // as an orphan (holding its session, MCP servers and memory) while the
      // registry believes the slot is free.
      if (!(await waitExit(DISPOSE_EXIT_WAIT_MS))) {
        this.log.warn({ pid: term.pid }, 'pty-session: claude did not exit on SIGHUP — sending SIGKILL');
        try { term.kill('SIGKILL'); } catch { /* already gone */ }
        if (!(await waitExit(DISPOSE_EXIT_WAIT_MS))) {
          this.log.error({ pid: term.pid }, 'pty-session: claude still running after SIGKILL');
        }
      }
    }
    this.term = null;
    try { this.vt.dispose(); } catch { /* ignore */ }
  }
}

/** How long dispose() waits for claude to exit after each signal. */
const DISPOSE_EXIT_WAIT_MS = 3000;

/** Factory: create a PtyClaudeSession from options. */
export function createPtyClaudeSession(
  options: PtyClaudeSessionOptions,
): IPtyClaudeSession {
  return new PtyClaudeSessionImpl(options);
}

/**
 * Make chat text safe to TYPE into the claude TUI. The text is untrusted (any
 * chat member wrote it) and goes in as raw keystrokes, so:
 * - CR / CRLF become LF (Ctrl-J, a newline inside the input box) — a bare CR
 *   is Enter and would submit half the prompt early;
 * - ESC, Ctrl-C and every other C0/C1 control byte (except LF) are dropped —
 *   they drive the TUI (interrupt, menus, escape sequences), they aren't text;
 *   TAB becomes spaces (it triggers completion);
 * - a leading `!` (bash mode: runs a shell command directly, outside the
 *   tool-permission hooks) or `#` (memory shortcut) gets a space in front, so
 *   it is sent to the model as ordinary text. `/` commands are left alone —
 *   slash passthrough is a deliberate bridge feature.
 */
export function sanitizePtyPrompt(text: string): string {
  let t = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  if (/^[!#]/.test(t)) t = ' ' + t;
  return t;
}

/**
 * Replace `file` atomically (temp file in the same dir + rename), keeping its
 * permission bits. ~/.claude.json holds the login / onboarding state of every
 * claude process on the machine: a plain writeFileSync interrupted midway, or
 * read by a starting claude mid-write, leaves a truncated file.
 */
function writeFileAtomic(file: string, data: string): void {
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}
