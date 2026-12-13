import { describe, it, expect } from 'vitest';
import {
  driveInteractiveTool,
  isAskReviewScreen,
  isExitPlanMenu,
  matchOptionIndex,
  matchSelectedOptions,
  parseAskMenuFromScreen,
} from '../src/engines/claude/pty/interactive-driver.js';

/**
 * parseAskMenuFromScreen turns the CLEAN terminal screen (PtyClaudeSession
 * screen(), via @xterm/headless) into the AskUserQuestion tool_input shape.
 * AskUserQuestion blocks before writing its tool_use to the jsonl (verified via
 * node-pty), so the screen is the only timely source — these fixtures are the
 * real claude 2.1.158 layouts captured from a live PTY.
 */

const single = [
  ' ☐ Color ',
  '',
  'What is your favorite color?',
  '',
  '❯ 1. Red',
  '     The color red.',
  '  2. Green',
  '     The color green.',
  '  3. Blue',
  '     The color blue.',
  '  4. Type something.',
  '────────────────────',
  '  5. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

const multiSelect = [
  '←  ☐ Toppings  ✔ Submit  →',
  '',
  'Which toppings would you like?',
  '',
  '❯ 1. [ ] Cheese',
  '  Add cheese.',
  '  2. [ ] Onion',
  '  Add onion.',
  '  3. [ ] Olives',
  '  Add olives.',
  '  5. [ ] Type something',
  '     Submit',
  '  6. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

const multiQuestion = [
  '←  ☐ Fruit  ☐ Toppings  ✔ Submit  →',
  '',
  'What is your favorite fruit?',
  '',
  '❯ 1. Apple',
  '     Crisp and sweet.',
  '  2. Banana',
  '     Soft and creamy.',
  '  3. Type something.',
  '  4. Chat about this',
  '',
  'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
].join('\n');

describe('parseAskMenuFromScreen', () => {
  it('parses a single-select question (clean labels + descriptions)', () => {
    const r = parseAskMenuFromScreen(single)!;
    expect(r).not.toBeNull();
    expect(r.questions).toHaveLength(1);
    const q = r.questions[0];
    expect(q.header).toBe('Color');
    expect(q.question).toBe('What is your favorite color?');
    expect(q.multiSelect).toBe(false);
    expect(q.options.map((o) => o.label)).toEqual(['Red', 'Green', 'Blue']);
    expect(q.options[0].description).toBe('The color red.');
  });

  it('parses a multi-select question (strips [ ] checkbox, sets multiSelect)', () => {
    const r = parseAskMenuFromScreen(multiSelect)!;
    expect(r.questions[0].multiSelect).toBe(true);
    expect(r.questions[0].header).toBe('Toppings');
    // "Type something" / "Submit" / "Chat about this" excluded as meta options.
    expect(r.questions[0].options.map((o) => o.label)).toEqual(['Cheese', 'Onion', 'Olives']);
  });

  it('parses the FIRST question of a multi-question (tab-bar) menu', () => {
    const r = parseAskMenuFromScreen(multiQuestion)!;
    expect(r.questions[0].header).toBe('Fruit');
    expect(r.questions[0].question).toBe('What is your favorite fruit?');
    expect(r.questions[0].options.map((o) => o.label)).toEqual(['Apple', 'Banana']);
  });

  it('returns null when the screen is not an AskUserQuestion menu', () => {
    expect(parseAskMenuFromScreen('just some text\n1. a\n2. b')).toBeNull();
    expect(parseAskMenuFromScreen('Would you like to proceed?\n1. Yes\n2. No')).toBeNull();
  });

  it('returns null on an AUQ footer with no real options (still rendering)', () => {
    expect(parseAskMenuFromScreen('A question?\nEnter to select · Esc to cancel')).toBeNull();
  });
});

// ── claude 2.1.346 layouts, captured from a live PTY ─────────────────────────
const RULE = '─'.repeat(120);
const SELECT = '  ↑/↓ to navigate · enter to select · esc to cancel';
const TOGGLE = '  ↑/↓ to navigate · space to toggle · esc to cancel';
const multi = (marks: string, opts: { focusSubmit?: boolean } = {}) => [
  RULE,
  '  Ask · Pets',
  '  Which pets?',
  `  ${opts.focusSubmit ? ' ' : '❯'} 1. [${marks[0]}] Cats`,
  '           Furry.',
  `    2. [${marks[1]}] Dogs`,
  '           Loyal.',
  `    3. [${marks[2]}] Birds`,
  '           Loud.',
  '    4. [ ] Type something else',
  `  ${opts.focusSubmit ? '❯' : ' '}    Submit`,
  opts.focusSubmit ? '  ↑/↓ to navigate · enter to confirm · esc to cancel' : TOGGLE,
].join('\n');

describe('parseAskMenuFromScreen — 2.1.346 layout', () => {
  it('reads only the menu, not a numbered list in the chat above it; undoes line wraps', () => {
    const q = parseAskMenuFromScreen([
      '⏺ 1. 茶起源于中国。',
      '  2. 发酵程度不同。 ✔',
      '  3. 计划见 ~/.claude/plans/witty-ocean.md',
      RULE,
      '  Ask · 重写方式',
      '  │ 现在有两种做法，一种是只换样式，另一种是整个换成新的组件库，你更',
      '  │ 希望我们采用哪一种做法？',
      '  ❯ 1. 保留',
      '       改动范围小，不需要重新学习新组件的',
      '       API，也便于复用。',
      '    2. 重写',
      '       Unified design system and',
      '       better ecosystem.',
      '    3. Type something else',
      SELECT,
    ].join('\n'))!.questions[0];
    expect(q).toEqual({
      header: '重写方式',
      question: '现在有两种做法，一种是只换样式，另一种是整个换成新的组件库，你更希望我们采用哪一种做法？',
      options: [
        { label: '保留', description: '改动范围小，不需要重新学习新组件的API，也便于复用。' },
        { label: '重写', description: 'Unified design system and better ecosystem.' },
      ],
      multiSelect: false,
    });
  });

  it('multi-select ("space to toggle"): the same result while options are being toggled', () => {
    const before = parseAskMenuFromScreen(multi('   '))!;
    expect(before.questions[0]).toMatchObject({ header: 'Pets', question: 'Which pets?', multiSelect: true });
    expect(before.questions[0].options.map((o) => o.label)).toEqual(['Cats', 'Dogs', 'Birds']);
    expect(parseAskMenuFromScreen(multi('✔ ✔'))).toEqual(before);
  });

  it('several questions: a ✔ appearing in the tab bar does not change the result', () => {
    const tab = (bar: string) => [RULE, bar, '  Which colors?', '  ❯ 1. [ ] Red', '           Red', '    2. [ ] Blue', '           Blue',
      '    3. [ ] Type something else', '       Next', '  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel'].join('\n');
    const r = parseAskMenuFromScreen(tab('  Ask  Fruit ✔   Colors   Submit'))!;
    expect(r.questions[0]).toMatchObject({ question: 'Which colors?', header: 'Which colors?' });
    expect(parseAskMenuFromScreen(tab('  Ask  Fruit ✔   Colors ✔   Submit'))).toEqual(r);
  });

  it('the review screen is not a question', () => {
    const review = [RULE, '  Ask  Fruit ✔   Colors ✔   Submit', '  Fruit:   Pear', '  Colors:  Red, Blue', '  ❯ 1. Submit answers', '    2. Cancel',
      '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel'].join('\n');
    expect(isAskReviewScreen(review)).toBe(true);
    expect(parseAskMenuFromScreen(review)).toBeNull();
    expect(isAskReviewScreen(multi('   '))).toBe(false);
  });
});

describe('a question asked in plan mode', () => {
  const ask = (option3: string, footer: string) => [RULE, '  Planning: /Users/someone/.claude/plans/jiggly-hugging-melody.md', '  Ask · Color', '  Red or blue?',
    '    1. Red', '       Choose red', '    2. Blue', '       Choose blue', `  ❯ 3. ${option3}`, footer].join('\n');

  it('is read as a question, never as the plan approval menu', () => {
    const open = ask('Type something else', SELECT);
    expect(parseAskMenuFromScreen(open)!.questions[0]).toMatchObject({ header: 'Color', question: 'Red or blue?' });
    expect(isExitPlanMenu(open)).toBe(false);
    // While a free-text answer is being typed the footer differs.
    const typing = ask('green', '  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel');
    expect(parseAskMenuFromScreen(typing)).toBeNull();
    expect(isExitPlanMenu(typing)).toBe(false);
  });
});

describe('matching an answer to the options', () => {
  it('needs the whole label: a reply that only contains one is free text', () => {
    expect(matchOptionIndex(['继续', '停止'], '继续')).toBe(0);
    expect(matchOptionIndex(['Use Redis', 'Skip'], 'use  redis')).toBe(0);
    expect(matchOptionIndex(['继续', '停止'], '不要继续')).toBe(-1);
    expect(matchOptionIndex(['继续', '停止'], '用户未及时回复，请自行判断继续')).toBe(-1);
    expect(matchOptionIndex(['继续'], '')).toBe(-1);
  });

  it('multi-select: labels joined with commas, also labels that contain one', () => {
    const o = ['Red', 'Red, dark', 'Blue'];
    expect(matchSelectedOptions(o, 'Red, Blue')).toEqual([0, 2]);
    expect(matchSelectedOptions(o, 'Red, dark, Blue')).toEqual([1, 2]);
    expect(matchSelectedOptions(o, 'Blue, Blue')).toEqual([2]);
    expect(matchSelectedOptions(o, 'Blue, and green')).toBeNull();
    expect(matchSelectedOptions(o, '')).toBeNull();
  });
});

describe('driveInteractiveTool — a lone multi-select question', () => {
  it('toggles the wanted options, moves to Submit and confirms', async () => {
    const marks = [' ', ' ', ' '];
    let onSubmit = false;
    let submitted = false;
    const keys: string[] = [];
    const session = {
      screen: () => (submitted ? [RULE, '❯ ', RULE, '  footer'].join('\n') : multi(marks.join(''), { focusSubmit: onSubmit })),
      sendKeys: (k: string) => {
        keys.push(k);
        if (/^[1-3]$/.test(k)) marks[Number(k) - 1] = '✔';
        else if (k === '\x1b[C') onSubmit = true;
        else if (k === '\r' && onSubmit) submitted = true;
      },
    } as any;
    const input = parseAskMenuFromScreen(session.screen())!;
    const questions = input.questions.map((q) => ({ ...q, options: q.options.map((o) => o.label) }));
    await driveInteractiveTool({
      session,
      tool: { name: 'AskUserQuestion', toolUseId: 't', input },
      response: { kind: 'answers', answers: { 'Which pets?': 'Cats, Birds' }, questions },
      logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
    });
    expect(keys).toEqual(['1', '3', '\x1b[C', '\r']);
    expect(submitted).toBe(true);
  }, 10_000);
});
