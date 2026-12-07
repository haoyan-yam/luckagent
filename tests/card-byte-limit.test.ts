import { describe, it, expect, vi } from 'vitest';
import { MAX_CONTENT_BYTES, headBytes, splitByBytes, tailBytes, truncateContent } from '../src/feishu/card-builder-utils.js';
import { sendFinalCardWithRetry } from '../src/bridge/final-delivery.js';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('card text fits Feishu byte limit', () => {
  it('a 12000-character Chinese reply is cut to the byte budget, keeping head and tail', () => {
    const text = '开头' + '中'.repeat(12000) + '结尾';
    const out = truncateContent(text);
    expect(bytes(out)).toBeLessThanOrEqual(MAX_CONTENT_BYTES);
    expect(out.startsWith('开头')).toBe(true);
    expect(out.endsWith('结尾')).toBe(true);
    expect(out).toContain('content truncated');
  });

  it('short and ASCII text within budget is untouched', () => {
    expect(truncateContent('hello')).toBe('hello');
    const ascii = 'a'.repeat(15000);
    expect(truncateContent(ascii)).toBe(ascii);
  });

  it('never splits a surrogate pair or a multibyte char', () => {
    const s = '😀'.repeat(10);
    expect(headBytes(s, 6)).toBe('😀');
    expect(tailBytes(s, 7)).toBe('😀');
    expect(headBytes('中文', 4)).toBe('中');
  });

  it('splitByBytes covers the whole text in bounded chunks', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `第${i}行内容`).join('\n');
    const chunks = splitByBytes(text, 5000);
    expect(chunks.join('')).toBe(text);
    for (const c of chunks) expect(bytes(c)).toBeLessThanOrEqual(5000);
  });
});

describe('final card fallback', () => {
  it('sends the whole reply as text chunks when every card update fails', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const sender = { updateCard: async () => false, sendText: async (_c: string, t: string) => { sent.push(t); } } as any;
    const reply = '结论：' + '内容'.repeat(9000) + '最后一句';
    const p = sendFinalCardWithRetry({
      sender, config: { name: 'b' } as any, logger: { warn() {}, error() {}, info() {} } as any,
      sessionManager: { addUsage() {}, getSession: () => ({ cumulativeCostUsd: 0 }) } as any,
      messageId: 'm', state: { status: 'complete', userPrompt: '', responseText: reply, toolCalls: [] } as any, chatId: 'c',
    });
    await vi.runAllTimersAsync();
    await p;
    vi.useRealTimers();
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[0].startsWith('✅ 结论')).toBe(true);
    expect(sent.at(-1)).toContain('最后一句');
  });
});
