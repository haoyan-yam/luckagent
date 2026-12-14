/**
 * PTY backend — did the prompt we typed actually reach the claude session?
 *
 * Prompts go in as raw keystrokes, so anything on screen that is not the input
 * box (a dialog, a menu) can swallow them. claude then sits idle, no Stop hook
 * ever fires, and the chat looks "running" until the 1h idle timeout. The
 * session transcript is the ground truth: a submitted prompt is written there
 * as a user record (or a queue entry when claude is busy) about 0.8s after we
 * type it — measured over 420 prompts, none took longer than 1s.
 */

import type { RawJsonlRecord } from './contract.js';
import { readTuiState } from './screen-state.js';

/** How long after typing a prompt may stay unseen before we call it lost. */
export const PROMPT_DELIVERY_TIMEOUT_MS = 30_000;

/**
 * Nothing was typed: a menu we do not know is up and would take the keystrokes
 * as its answer. claude itself is fine, so this must not count as a crash.
 */
export class MenuBlockedError extends Error {}

/** User-role text claude writes by itself — never a prompt we typed. */
const SYNTHETIC_USER_TEXT = /^\s*(?:<command-name>|<command-message>|<local-command-|<task-notification|\[Request interrupted)/;

/** A finished background task reporting in, queued next to our prompts. */
export function isTaskNotification(content: unknown): boolean {
  return typeof content === 'string' && /^\s*<task-notification/.test(content);
}

/** The record claude writes last when a running turn is interrupted. */
export function isInterruptRecord(rec: RawJsonlRecord): boolean {
  if (rec.type !== 'user' || rec.isSidechain) return false;
  const content = (rec.message as Record<string, unknown> | undefined)?.content;
  const texts = Array.isArray(content) ? content.map((b: { text?: unknown } | null) => b?.text) : [content];
  return texts.some((t) => typeof t === 'string' && t.startsWith('[Request interrupted by user'));
}

/**
 * The prompt text carried by a transcript record, or null when the record is
 * not a submitted prompt (tool results, slash-command echoes, compaction
 * summaries, subagent traffic …).
 */
export function submittedPromptText(rec: RawJsonlRecord): string | null {
  let text: string | null = null;
  if (rec.type === 'queue-operation') {
    if (rec.operation === 'enqueue' && typeof rec.content === 'string') text = rec.content;
  } else if (rec.type === 'user') {
    if (rec.isSidechain || rec.isMeta || rec.isCompactSummary) return null;
    const content = (rec.message as Record<string, unknown> | undefined)?.content;
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      const blocks = content as Array<{ type?: string; text?: string }>;
      if (blocks.some((b) => b?.type === 'tool_result')) return null;
      text = blocks.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
    }
  }
  if (!text?.trim() || SYNTHETIC_USER_TEXT.test(text)) return null;
  return text;
}

/** When claude wrote the record (epoch ms); now, when it does not say. */
export function recordTime(rec: RawJsonlRecord): number {
  const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  return Number.isNaN(at) ? Date.now() : at;
}

/** Whitespace / control bytes are not preserved by the TUI — ignore them. */
// eslint-disable-next-line no-control-regex
const squish = (s: string) => s.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, '');

/** True when the whole typed prompt is in the received text (nothing was cut off). */
export function promptArrivedIntact(typed: string, received: string): boolean {
  return squish(received).includes(squish(typed));
}

/**
 * Commands that make claude continue in a DIFFERENT transcript file. Our
 * scanner keeps tailing the old one, so absence of a record proves nothing.
 */
export function movesTranscript(prompt: string): boolean {
  return /^\s*\/(?:clear|new|reset|resume|continue|branch|fork)\b/i.test(prompt);
}

/** claude is visibly working (status line sits just above the input box). */
export function screenShowsBusy(screen: string): boolean {
  if (readTuiState(screen).running) return true;
  // Status line only (`✻ Compacting conversation…`), not chat text about compacting.
  return screen.split('\n').filter((l) => l.trim()).slice(-12).some((l) => /^\s*[^\w\s]\s+Compacting\b.*…/i.test(l));
}

/** Screen text for a log line: blank rows dropped, size capped (bottom kept). */
export function screenForLog(screen: string): string {
  return screen.split('\n').map((l) => l.trimEnd()).filter(Boolean).join('\n').slice(-4000);
}
