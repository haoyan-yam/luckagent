import { describe, it, expect } from 'vitest';
import { readTuiState } from '../src/engines/claude/pty/screen-state.js';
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

  it('a panel, an echoed prompt, or a blank screen is not an input box', () => {
    expect(readTuiState([RULE, '  Session kind: interactive', '  ←/→ to switch · esc to close'].join('\n')).hasInputBox).toBe(false);
    expect(readTuiState('❯ 在吗\n⏺ 在').hasInputBox).toBe(false);
    expect(readTuiState('')).toEqual({ hasInputBox: false, running: false, menuUp: false });
  });
});
