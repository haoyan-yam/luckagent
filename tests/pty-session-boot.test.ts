import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.setConfig({ testTimeout: 20_000 });
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * PtyClaudeSession boot robustness:
 *   - the Bypass Permissions disclaimer is accepted ONLY once the screen shows
 *     the pointer on "Yes, I accept" (claude 2.1.29x renders an index-less menu
 *     focused on "No, exit" — a blind "2" + Enter exits claude);
 *   - a resume id whose transcript was never written starts a fresh session
 *     instead of wedging every later turn on "No conversation found".
 *
 * node-pty is replaced by a scripted fake TUI that reacts to keystrokes.
 */

type Variant = 'indexless' | 'indexed-digit-focus' | 'digit-confirms' | 'unresponsive';

interface FakeTerm {
  args: string[];
  writes: string[];
  exitCode: number | null;
  emit(data: string): void;
}

const fake: { variant: Variant; term: FakeTerm | null; ignoreHup?: boolean } = { variant: 'indexless', term: null };

vi.mock('node-pty', () => ({
  spawn: (_file: string, args: string[]) => {
    let dataCb: ((d: string) => void) | null = null;
    let exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null;
    let focusYes = false;
    let inDialog = true;
    const variant = fake.variant;
    const indexed = variant !== 'indexless';

    const render = (lines: string[]) => dataCb?.('\x1b[2J\x1b[H' + lines.join('\r\n'));
    const drawDialog = () =>
      render([
        'WARNING: Claude Code running in Bypass Permissions mode',
        '',
        'In Bypass Permissions mode, Claude Code will not ask for your approval.',
        '',
        `${focusYes ? ' ' : '❯'} ${indexed ? '1. ' : ''}No, exit`,
        `${focusYes ? '❯' : ' '} ${indexed ? '2. ' : ''}Yes, I accept`,
        '',
        'Enter to confirm · Esc to cancel',
      ]);
    // Like real claude, the post-accept frame (welcome banner + input box) is
    // large enough to roll the dialog out of the idle detector's ring tail.
    const banner = Array.from({ length: 12 }, (_, i) => `│ Welcome to Claude Code — tip line ${i} ${'·'.repeat(40)} │`);
    const drawInput = () => render([...banner, '╭──────╮', '│ ❯    │', '╰──────╯', '  ? for shortcuts']);

    const term: FakeTerm & Record<string, unknown> = {
      args,
      writes: [],
      exitCode: null,
      emit: (d: string) => dataCb?.(d),
      onData: (cb: (d: string) => void) => {
        dataCb = cb;
        setTimeout(drawDialog, 20);
      },
      onExit: (cb: (e: { exitCode: number }) => void) => {
        exitCb = cb;
      },
      kills: [] as string[],
      kill: (sig?: string) => {
        (term.kills as string[]).push(sig ?? 'SIGHUP');
        if (fake.ignoreHup && sig !== 'SIGKILL') return;
        if (term.exitCode === null) { term.exitCode = 0; exitCb?.({ exitCode: 0 }); }
      },
      write: (k: string) => {
        term.writes.push(k);
        if (!inDialog) return;
        if (k === '\r') {
          if (focusYes) {
            inDialog = false;
            setTimeout(drawInput, 20);
          } else {
            term.exitCode = 1;
            exitCb?.({ exitCode: 1 });
          }
          return;
        }
        if (variant === 'unresponsive') return;
        if (k === '\x1b[B' && variant === 'indexless') focusYes = true;
        if (k === '2' && variant === 'indexed-digit-focus') focusYes = true;
        if (k === '2' && variant === 'digit-confirms') {
          inDialog = false;
          setTimeout(drawInput, 20);
          return;
        }
        setTimeout(drawDialog, 20);
      },
    };
    fake.term = term;
    return term;
  },
}));

const { createPtyClaudeSession } = await import('../src/engines/claude/pty/pty-session.js');
const { MenuBlockedError } = await import('../src/engines/claude/pty/prompt-delivery.js');
const { claudeProjectsDir } = await import('../src/engines/claude/session-lister.js');

function logger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), child: vi.fn() } as any;
}

let home: string;
let cwd: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-boot-home-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-boot-cwd-'));
  process.env.HOME = home; // ensureFolderTrusted / claudeProjectsDir use os.homedir()
  fake.term = null;
  fake.ignoreHup = false;
});

afterEach(() => {
  process.env.HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

function makeSession(opts: { resume?: string } = {}) {
  return createPtyClaudeSession({ cwd, settingsPath: '/dev/null', logger: logger(), ...opts }) as any;
}

/** Drive the bypass handling directly (skips ready()'s fixed 2.5s settle). */
async function waitIdle(s: any): Promise<void> {
  await new Promise((r) => setTimeout(r, 100)); // let the fake draw the dialog
  const started = Date.now();
  await s.waitForIdleInput();
  // Must reach a genuinely idle input box, not the 15s "typing anyway" timeout.
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(s.log.warn).not.toHaveBeenCalledWith(expect.anything(), 'pty-session: idle-input wait timed out — typing anyway');
}

describe('PtyClaudeSession — bypass disclaimer', () => {
  it('index-less menu (focus on "No, exit"): moves ↓ to "Yes, I accept" before Enter', async () => {
    fake.variant = 'indexless';
    const s = makeSession();
    await waitIdle(s);
    const t = fake.term!;
    expect(t.exitCode).toBeNull();
    expect(t.writes).toEqual(['\x1b[B', '\r']);
    expect(s.screen()).toContain('? for shortcuts');
    await s.dispose();
  });

  it('indexed menu where only the digit moves focus: falls back to "2", then Enter', async () => {
    fake.variant = 'indexed-digit-focus';
    const s = makeSession();
    await waitIdle(s);
    const t = fake.term!;
    expect(t.exitCode).toBeNull();
    expect(t.writes).toEqual(['\x1b[B', '2', '\r']);
    await s.dispose();
  });

  it('digit-select build that confirms immediately: no extra Enter needed', async () => {
    fake.variant = 'digit-confirms';
    const s = makeSession();
    await waitIdle(s);
    const t = fake.term!;
    expect(t.exitCode).toBeNull();
    expect(t.writes).toEqual(['\x1b[B', '2']);
    await s.dispose();
  });

  it('pointer cannot be confirmed: never presses Enter, fails fast with a clear error', async () => {
    fake.variant = 'unresponsive';
    const s = makeSession();
    const started = Date.now();
    await expect(waitIdle(s)).rejects.toThrow(/Bypass Permissions disclaimer/);
    expect(Date.now() - started).toBeLessThan(10_000); // well under the 15s idle timeout
    const t = fake.term!;
    expect(t.writes).not.toContain('\r');
    expect(t.writes).not.toContain('\x1b'); // Esc = "No, exit" too
    expect(t.exitCode).toBeNull();
    await s.dispose();
  });
});

describe('PtyClaudeSession — resume menu', () => {
  const RULE = '─'.repeat(120);
  const OPTIONS = ['Resume from summary (instant, recommended)', 'Resume full session as-is', "Don't ask again"];

  /** Real menu of claude 2.1.346 (Samsclubbot, 2026-12-14 13:44), reacting to keys after `lag` ms. */
  async function openMenu(opts: { lag?: number; focus?: number; frozen?: boolean } = {}) {
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 100));
    const t = fake.term as any;
    const picked: string[] = [];
    let focus = opts.focus ?? 0;
    const draw = () => t.emit('\x1b[2J\x1b[H' + ['❯ 1. 上一条消息', '⏺ 好的', RULE,
      '  This session is 1h 11m old and 162.7k tokens.',
      '  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
      ...OPTIONS.map((o, i) => `  ${i === focus ? '❯' : ' '} ${i + 1}. ${o}`),
      '  enter to confirm · esc to cancel'].join('\r\n'));
    t.write = (k: string) => {
      t.writes.push(k);
      if (opts.frozen) return;
      setTimeout(() => {
        if (picked.length) return;
        if (k === '\x1b[B') { focus = (focus + 1) % OPTIONS.length; draw(); }
        if (k === '\r') {
          picked.push(OPTIONS[focus]);
          t.emit('\x1b[2J\x1b[H' + [RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\r\n'));
        }
      }, opts.lag ?? 20);
    };
    draw();
    await new Promise((r) => setTimeout(r, 50));
    return { s, t, picked };
  }

  it.each([
    ['pointer on the first option', {}, ['\x1b[B', '\r']],
    ['claude reacts slowly: waits for the pointer, no extra key', { lag: 900 }, ['\x1b[B', '\r']],
    ['pointer on the last option: wraps around', { focus: 2 }, ['\x1b[B', '\x1b[B', '\r']],
    ['pointer already there', { focus: 1 }, ['\r']],
  ])('%s → resumes the full session, then is idle', async (_name, opts, keys) => {
    const { s, t, picked } = await openMenu(opts);
    await s.waitForIdleInput();
    expect(picked).toEqual(['Resume full session as-is']);
    expect(t.writes).toEqual(keys);
    expect(s.log.warn).not.toHaveBeenCalled();
    await s.dispose();
  });

  it('pointer does not move: nothing is confirmed or typed, the turn fails', async () => {
    const { s, t } = await openMenu({ frozen: true });
    s.ready = async () => {};
    await expect(s.typePrompt('3 点开会')).rejects.toBeInstanceOf(MenuBlockedError);
    expect(t.writes).toEqual(['\x1b[B']);
    await s.dispose();
  });
});

describe('PtyClaudeSession — idle-input timeout', () => {
  it('unknown menu: logs what claude was showing, types nothing into it', async () => {
    fake.variant = 'indexless';
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 100));
    // An unknown blocking menu (large enough to push the first dialog out of the ring tail).
    fake.term!.emit('\x1b[2J\x1b[H' + ['·'.repeat(110), '·'.repeat(110), '·'.repeat(110), '·'.repeat(110), '·'.repeat(110), '·'.repeat(110), '·'.repeat(110),
      'Some unexpected question', '❯ 1. First choice', '  2. Second choice'].join('\r\n'));
    await new Promise((r) => setTimeout(r, 50)); // the screen grid updates asynchronously
    s.ready = async () => {};
    await expect(s.typePrompt('在吗')).rejects.toBeInstanceOf(MenuBlockedError);
    expect(fake.term!.writes).toEqual([]);
    const call = s.log.error.mock.calls.find((c: any[]) => c[1] === 'pty-session: a menu is blocking the input box — prompt not typed');
    expect(call?.[0]).toMatchObject({ sessionId: s.sessionId, resumed: false, hasInputBox: false, running: false, menuUp: true });
    expect(call[0].screen).toContain('Some unexpected question');
    expect(call[0].screen).toContain('❯ 1. First choice');
    await s.dispose();
  });

  it('no menu, just no idle input box: still types', async () => {
    const s = makeSession();
    s.ready = async () => {};
    await new Promise((r) => setTimeout(r, 100));
    fake.term!.emit('\x1b[2J\x1b[Hsomething unrecognised');
    await new Promise((r) => setTimeout(r, 50));
    await s.typePrompt('hi');
    expect(fake.term!.writes.slice(0, 3)).toEqual(['h', 'i', '\r']);
    expect(s.log.warn).toHaveBeenCalledWith(expect.objectContaining({ menuUp: false }), 'pty-session: idle-input wait timed out — typing anyway');
    await s.dispose();
  }, 25_000);
});

describe('PtyClaudeSession — idle detection reads the screen, not the output log', () => {
  const RULE = '─'.repeat(120);
  const frame = (footer: string) => '\x1b[2J\x1b[H' + [RULE, '❯ ', RULE, footer].join('\r\n');

  it('a finished short turn is idle at once, though the log tail still has "esc to interrupt"', async () => {
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 100));
    fake.term!.emit(frame('  bypass permissions on · esc to interrupt'));
    // claude clears only the hint, then prints nothing more.
    fake.term!.emit('\x1b[4;25H\x1b[K');
    await new Promise((r) => setTimeout(r, 50));
    expect(s.snapshot().slice(-700)).toContain('esc to interrupt');
    expect(s.screen()).not.toContain('esc to interrupt');
    const started = Date.now();
    await s.waitForIdleInput();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(s.log.warn).not.toHaveBeenCalled();
    await s.dispose();
  });

  it('a long turn is not idle, though spinner output pushed the hint out of the log tail', async () => {
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 100));
    fake.term!.emit(frame('  bypass permissions on · esc to interrupt'));
    fake.term!.emit('\x1b[10;1H✻ 1s'.repeat(400) + '\x1b[2;3H❯');
    await new Promise((r) => setTimeout(r, 50));
    expect(s.snapshot().slice(-700)).not.toContain('esc to interrupt');
    let idle = false;
    const waiting = s.waitForIdleInput().then(() => { idle = true; });
    await new Promise((r) => setTimeout(r, 2_000));
    expect(idle).toBe(false);
    fake.term!.emit(frame('  bypass permissions on')); // the turn ends
    await waiting;
    expect(s.log.warn).not.toHaveBeenCalled();
    await s.dispose();
  });

  it('the safety second Enter is not pressed into a menu that already opened', async () => {
    const menu = [RULE, '  Tea or coffee?', '  ❯ 1. Tea', '    2. Coffee', '  enter to select · esc to cancel'];
    for (const [screen, enters] of [[menu, 1], [[RULE, '❯ ', RULE, '  bypass permissions on'], 2]] as const) {
      const s = makeSession();
      s.ready = async () => {}; // skip the fixed boot settle
      await new Promise((r) => setTimeout(r, 100));
      fake.term!.emit(frame('  bypass permissions on'));
      await new Promise((r) => setTimeout(r, 50));
      const typing = s.typePrompt('hi');
      await vi.waitFor(() => expect(fake.term!.writes).toContain('\r'), { timeout: 5_000 });
      fake.term!.emit('\x1b[2J\x1b[H' + screen.join('\r\n'));
      await typing;
      expect(fake.term!.writes.filter((k) => k === '\r')).toHaveLength(enters);
      await s.dispose();
    }
  });

  it('a turn stopped during the wait is dropped without a keystroke', async () => {
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 100));
    fake.term!.emit(frame('  bypass permissions on'));
    await new Promise((r) => setTimeout(r, 50));
    await s.typePrompt('别执行', () => false);
    expect(fake.term!.writes).toEqual([]);
    await s.dispose();
  });
});

describe('PtyClaudeSession — resume fallback', () => {
  it('resumes when the transcript exists', async () => {
    fake.variant = 'indexless';
    const id = '11111111-2222-3333-4444-555555555555';
    const dir = claudeProjectsDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
    const s = makeSession({ resume: id });
    expect(s.resumed).toBe(true);
    expect(s.sessionId).toBe(id);
    expect(s.jsonlPath).toBe(path.join(dir, `${id}.jsonl`));
    expect(fake.term!.args).toEqual(expect.arrayContaining(['--resume', id]));
    expect(fake.term!.args).not.toContain('--session-id');
    await s.dispose();
  });

  it('starts a fresh session when the resume transcript was never written', async () => {
    fake.variant = 'indexless';
    const id = '797264bb-0000-0000-0000-000000000000';
    const s = makeSession({ resume: id });
    expect(s.resumed).toBe(false);
    expect(s.sessionId).not.toBe(id);
    expect(s.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.jsonlPath).toBe(path.join(claudeProjectsDir(cwd), `${s.sessionId}.jsonl`));
    const args = fake.term!.args;
    expect(args).not.toContain('--resume');
    expect(args).toEqual(expect.arrayContaining(['--session-id', s.sessionId]));
    await s.dispose();
  });

  it('no resume requested: self-generated id, not resumed', async () => {
    fake.variant = 'indexless';
    const s = makeSession();
    expect(s.resumed).toBe(false);
    expect(fake.term!.args).toEqual(expect.arrayContaining(['--session-id', s.sessionId]));
    await s.dispose();
  });
});

describe('sanitizePtyPrompt', () => {
  it('keeps text and newlines, drops TUI control bytes, never enters bash/memory mode', async () => {
    const { sanitizePtyPrompt } = await import('../src/engines/claude/pty/pty-session.js');
    expect(sanitizePtyPrompt('第一行\n第二行')).toBe('第一行\n第二行');
    expect(sanitizePtyPrompt('a\r\nb\rc')).toBe('a\nb\nc');
    expect(sanitizePtyPrompt('x\x1b[2Jy\x03z\x7f')).toBe('x[2Jyz');
    expect(sanitizePtyPrompt('!rm -rf ~')).toBe(' !rm -rf ~');
    expect(sanitizePtyPrompt('# remember this')).toBe(' # remember this');
    expect(sanitizePtyPrompt('/compact')).toBe('/compact');
    expect(sanitizePtyPrompt('a\tb')).toBe('a  b');
  });
});

describe('PtyClaudeSession — ~/.claude.json seeding', () => {
  it('trusts both the given and the symlink-resolved cwd, keeps other state and the file mode', async () => {
    fake.variant = 'indexless';
    const cfg = path.join(home, '.claude.json');
    fs.writeFileSync(cfg, JSON.stringify({ oauthAccount: { id: 'keep-me' }, projects: { '/other': { x: 1 } } }), { mode: 0o600 });
    const link = path.join(home, 'link-cwd');
    fs.symlinkSync(cwd, link);
    const s = createPtyClaudeSession({ cwd: link, settingsPath: '/dev/null', logger: logger() }) as any;
    const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    expect(saved.oauthAccount.id).toBe('keep-me');
    expect(saved.projects['/other']).toEqual({ x: 1 });
    expect(saved.projects[link].hasTrustDialogAccepted).toBe(true);
    expect(saved.projects[fs.realpathSync(cwd)].hasTrustDialogAccepted).toBe(true);
    expect(saved.bypassPermissionsModeAccepted).toBe(true);
    expect(fs.statSync(cfg).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(home).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    await s.dispose();
  });
});

describe('PtyClaudeSession — dispose confirms the process is gone', () => {
  it('escalates to SIGKILL when claude ignores SIGHUP', async () => {
    fake.variant = 'indexless';
    fake.ignoreHup = true;
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 50));
    const t = fake.term as any;
    await s.dispose();
    expect(t.kills).toEqual(['SIGHUP', 'SIGKILL']);
    expect(t.exitCode).toBe(0);
  }, 10_000);

  it('a normal exit needs only SIGHUP', async () => {
    fake.variant = 'indexless';
    const s = makeSession();
    await new Promise((r) => setTimeout(r, 50));
    const t = fake.term as any;
    await s.dispose();
    expect(t.kills).toEqual(['SIGHUP']);
  });
});
