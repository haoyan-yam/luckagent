import { describe, it, expect } from 'vitest';
import { RESUME_FULL, readTuiState, resumeMenuFocus } from '../src/engines/claude/pty/screen-state.js';
import { parseAskMenuFromScreen } from '../src/engines/claude/pty/interactive-driver.js';
import { screenShowsBusy } from '../src/engines/claude/pty/prompt-delivery.js';

/** Screens below are captured from claude 2.1.346 at 120x40. */
const RULE = '─'.repeat(120);
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const tui = (above: string[], opts: { input?: string[]; footer?: string } = {}) =>
  [...above, '', RULE, ...(opts.input ?? ['❯ ']), RULE, opts.footer ?? FOOTER].join('\n');

const IDLE = { hasInputBox: true, running: false, menuUp: false };
const RUNNING = { hasInputBox: true, running: true, menuUp: false };

describe('readTuiState — idle', () => {
  it.each([
    ['boot with placeholder', tui(['  ◐ medium · /effort'], { input: ['❯ Try "fix typecheck errors"'], footer: `${FOOTER} · ← for agents` })],
    ['after a short turn', tui(['❯ Reply with just: ok', '⏺ ok', '✻ Worked for 3s · done 6:19 PM'])],
    ['after an interrupt', tui(['⏺ partial'], { footer: '  Press ctrl+c again to exit' })],
    ['multi-line text left in the box', tui([], { input: ['❯ line one', '  line two', '❯ pasted'] })],
    ['numbered text in the box is not a menu', tui([], { input: ['❯ 1. do this first'] })],
    ['bordered box of older builds', ['╭──────╮', '│ ❯    │', '╰──────╯', '  ? for shortcuts'].join('\n')],
  ])('%s', (_n, screen) => expect(readTuiState(screen)).toEqual(IDLE));

  it('chat text quoting the TUI phrases does not count', () => {
    const screen = tui([
      '❯ 1. 先看 esc to interrupt 是什么',
      '⏺ 屏幕底部的 "esc to interrupt" 表示正在运行；菜单写着 enter to select。',
      '  Compacting 是压缩对话…',
    ]);
    expect(readTuiState(screen)).toEqual(IDLE);
    expect(screenShowsBusy(screen)).toBe(false);
  });
});

describe('readTuiState — running', () => {
  it.each([
    ['footer hint', tui(['✢ Actioning… (6s · ↓ 123 tokens)', '  ⎿  Tip: Run /x'], { footer: `${FOOTER} · esc to interrupt` })],
    ['footer hint followed by more', tui([], { footer: `${FOOTER} · esc to interrupt · ← for agents` })],
    ['hint on the spinner line (older builds)', tui(['✻ Thinking… (3s · esc to interrupt)'])],
    ['compacting', tui(['✻ Compacting conversation… (0s · ↓ 3 tokens)'], { footer: `${FOOTER} · esc to interrupt` })],
  ])('%s', (_n, screen) => {
    expect(readTuiState(screen)).toEqual(RUNNING);
    expect(screenShowsBusy(screen)).toBe(true);
  });
});

describe('readTuiState — no input box', () => {
  it('AskUserQuestion menu', () => {
    const screen = [RULE, '  Ask · Drink', '', '  Tea or coffee?', '', '  ❯ 1. Tea', '       Choose tea', '    2. Coffee', '', '  ↑/↓ to navigate · enter to select · esc to cancel'].join('\n');
    expect(readTuiState(screen)).toEqual({ hasInputBox: false, running: false, menuUp: true });
  });

  it('a dialog whose pointer has no number, under a rule', () => {
    const screen = [RULE, '  Resume?', '  ❯ Resume from summary', '    Resume full session as-is', '  Enter to confirm · Esc to cancel'].join('\n');
    expect(readTuiState(screen)).toEqual({ hasInputBox: false, running: false, menuUp: true });
  });

  it('resume menu (real screen, claude 2.1.346): tells which option the pointer is on', () => {
    const screen = (focus: number) => ['❯ 在吗', '✻ Baked for 10m 52s · done 12:32 PM', RULE,
      '  This session is 1h 11m old and 162.7k tokens.',
      '  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
      ...['Resume from summary (instant, recommended)', 'Resume full session as-is', "Don't ask again"]
        .map((o, i) => `  ${i === focus ? '❯' : ' '} ${i + 1}. ${o}`),
      '  enter to confirm · esc to cancel'].join('\n');
    expect(resumeMenuFocus(screen(0))).toBe('Resume from summary (instant, recommended)');
    expect(resumeMenuFocus(screen(1))).toBe(RESUME_FULL);
    expect(resumeMenuFocus(screen(2))).toBe("Don't ask again");
    expect(readTuiState(screen(0)).menuUp).toBe(true);
    // Not a question of the model's: no question card for it.
    expect(parseAskMenuFromScreen(screen(0))).toBeNull();
    // Quoted in the chat above an idle input box, or another menu: not ours.
    expect(resumeMenuFocus([screen(0), RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'].join('\n'))).toBeNull();
    expect(resumeMenuFocus([RULE, '  ❯ 1. Tea', '    2. Coffee', '  enter to select · esc to cancel'].join('\n'))).toBeNull();
  });

  it('a panel, an echoed prompt, or a blank screen is not an input box', () => {
    expect(readTuiState([RULE, '  Session kind: interactive', '  ←/→ to switch · esc to close'].join('\n')).hasInputBox).toBe(false);
    expect(readTuiState('❯ 在吗\n⏺ 在').hasInputBox).toBe(false);
    expect(readTuiState('')).toEqual({ hasInputBox: false, running: false, menuUp: false });
  });
});
