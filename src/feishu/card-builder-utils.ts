/**
 * Shared utilities for Feishu card builders (v1 and v2).
 *
 * Both card-builder.ts (schema v1) and card-builder-v2.ts (schema v2) use
 * the same status config, background-task icons, content length limit, and
 * truncation helpers.  This file is the single source of truth; import from
 * here — do NOT copy these into individual builder files.
 */
import type { BackgroundEvent, CardStatus } from '../types.js';

// ---------------------------------------------------------------------------
// Status display config
// ---------------------------------------------------------------------------

export const STATUS_CONFIG: Record<CardStatus, { color: string; title: string; icon: string }> = {
  thinking:          { color: 'blue',   title: 'Thinking...',       icon: '🔵' },
  running:           { color: 'blue',   title: 'Running...',        icon: '🔵' },
  complete:          { color: 'green',  title: 'Complete',          icon: '🟢' },
  error:             { color: 'red',    title: 'Error',             icon: '🔴' },
  waiting_for_input: { color: 'yellow', title: 'Waiting for Input', icon: '🟡' },
  // Blue with a distinct title so users can tell a between-turn burst card
  // apart from both a live "running" turn and a finished "complete" reply
  // without reading body text.  See message-bridge.flushSpontaneous.
  agent_activity:    { color: 'blue',   title: 'Agent activity',    icon: '🔵' },
};

// ---------------------------------------------------------------------------
// Background-task status icons
// ---------------------------------------------------------------------------

export const BG_ICON: Record<'running' | 'completed' | 'failed' | 'stopped', string> = {
  running:   '⏳',
  completed: '✅',
  failed:    '❌',
  stopped:   '⏹️',
};

// ---------------------------------------------------------------------------
// Background section rendering  [design-note R]
// ---------------------------------------------------------------------------

/** 逐条列出的（非 completed）后台任务行数上限，超出折叠成计数。 */
const MAX_BG_LINES = 6;

/**
 * [design-note R] 后台任务区块统一渲染（v1/v2 builder 共用，勿各自复制）。
 * 收敛规则——与工具行「用户只关心最终答案」同一哲学：
 *   - 终卡（complete/error）整块隐藏，后台结果由最终回复正文交代；
 *   - 只逐条列 failed/stopped/running（失败优先，保证可见），completed 折叠为计数；
 *   - 逐条上限 MAX_BG_LINES，溢出折叠成「另有 N 个运行中」。
 * 描述/lastEvent 的去代码化（人话关联、命令回显判重、去 URL）在数据层
 * stream-processor 完成，这里只管排版。
 */
export function formatBackgroundSection(
  events: BackgroundEvent[] | undefined,
  status: CardStatus,
): string | null {
  if (!events || events.length === 0) return null;
  if (status === 'complete' || status === 'error') return null;

  const failed  = events.filter((ev) => ev.status === 'failed' || ev.status === 'stopped');
  const running = events.filter((ev) => ev.status === 'running');
  const done    = events.length - failed.length - running.length;

  const listed = [...failed, ...running].slice(0, MAX_BG_LINES);
  const lines = listed.map((ev) => {
    const icon    = BG_ICON[ev.status];
    const shortId = ev.taskId.slice(0, 6);
    const desc    = truncate(ev.description, 60);
    const last    = ev.lastEvent ? ` — _${truncate(ev.lastEvent, 100)}_` : '';
    return `${icon} **${desc}** \`${shortId}\`${last}`;
  });
  const hidden = failed.length + running.length - listed.length;
  if (hidden > 0) lines.push(`… 另有 ${hidden} 个运行中`);
  if (done > 0) lines.push(`✅ ${done} 个已完成`);
  return '📡 **Background**\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// Content truncation
// ---------------------------------------------------------------------------

/** Hard character limit for response text sent to Feishu. */
export const MAX_CONTENT_LENGTH = 28000;
/**
 * Byte budget for the response text. Feishu caps the whole card request at
 * ~30 KB of UTF-8, and a CJK character is 3 bytes — 28000 Chinese characters
 * is ~84 KB, so long Chinese replies failed to render at all. Leave room for
 * the rest of the card (tool list, footer, team block).
 */
export const MAX_CONTENT_BYTES = 20000;

/**
 * Truncate `text` to `max` characters, appending an ellipsis if shortened.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

/** Longest prefix of `text` within `maxBytes` UTF-8 bytes (never splits a character). */
export function headBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid; else hi = mid - 1;
  }
  // Don't end on a lone high surrogate.
  const code = text.charCodeAt(lo - 1);
  if (lo > 0 && code >= 0xd800 && code <= 0xdbff) lo--;
  return text.slice(0, lo);
}

/** Longest suffix of `text` within `maxBytes` UTF-8 bytes. */
export function tailBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) hi = mid; else lo = mid + 1;
  }
  const code = text.charCodeAt(lo);
  if (lo < text.length && code >= 0xdc00 && code <= 0xdfff) lo++;
  return text.slice(lo);
}

/**
 * Truncate the response body to fit a Feishu card — by characters AND UTF-8
 * bytes — keeping the head and tail so both the opening and closing context
 * stay visible.
 */
export function truncateContent(text: string): string {
  if (text.length <= MAX_CONTENT_LENGTH && Buffer.byteLength(text, 'utf8') <= MAX_CONTENT_BYTES) return text;
  const marker = '\n\n... (content truncated) ...\n\n';
  const halfChars = Math.floor(MAX_CONTENT_LENGTH / 2) - 50;
  const halfBytes = Math.floor((MAX_CONTENT_BYTES - Buffer.byteLength(marker, 'utf8')) / 2);
  const head = headBytes(text.slice(0, halfChars), halfBytes);
  const tail = tailBytes(text.slice(-halfChars), halfBytes);
  return head + marker + tail;
}

/**
 * Split `text` into chunks of at most `maxBytes` UTF-8 bytes, preferring line
 * breaks — for the plain-text fallback when the final card can't be updated.
 */
export function splitByBytes(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    let piece = headBytes(rest, maxBytes);
    if (piece.length < rest.length) {
      const nl = piece.lastIndexOf('\n');
      if (nl > piece.length / 2) piece = piece.slice(0, nl + 1);
    }
    if (piece.length === 0) piece = rest.slice(0, 1);
    chunks.push(piece);
    rest = rest.slice(piece.length);
  }
  return chunks;
}
