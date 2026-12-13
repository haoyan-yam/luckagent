/**
 * PTY backend — what is the claude TUI doing right now?
 *
 * Reads the CURRENT screen grid (`session.screen()`), never the append-log
 * (`session.snapshot()`): an idle TUI prints nothing, so after a short turn the
 * log's tail keeps the dead "esc to interrupt" footer for minutes (prompts
 * waited out the 15s idle timeout), and during a long turn spinner redraws push
 * the live one out of the tail (claude looked idle while running).
 */

export interface TuiState {
  /** The prompt input box is on screen (`❯` framed by two rules). */
  hasInputBox: boolean;
  /** The model is working ("esc to interrupt" in the footer or spinner line). */
  running: boolean;
  /** A blocking selection menu is up. */
  menuUp: boolean;
}

/** Top / bottom edge of the input box: a long rule, or a drawn `╭──╮` border. */
const EDGE = /^\s*(?:─{20,}|[╭╰┌└]─{3,})/;
/** First row inside the box (or a menu pointer / an echoed prompt outside it). */
const POINTER = /^\s*[│|]?\s*❯/;
const INTERRUPT_HINT = /esc\s+to\s+interrupt/i;
/** Older builds print the hint on the spinner line: `✻ Thinking… (3s · esc to interrupt)`. */
const SPINNER_WITH_HINT = /^\s*[^\w\s]\s.*…\s*\(.*esc\s+to\s+interrupt/i;

/** Rows [top, bottom] of the input box, or null. The box is the lowest match. */
function findInputBox(rows: string[]): { top: number; bottom: number } | null {
  let bottom = -1;
  for (let y = rows.length - 1; y >= 0; y--) {
    if (!EDGE.test(rows[y])) continue;
    if (bottom > y + 1 && POINTER.test(rows[y + 1])) return { top: y, bottom };
    bottom = y;
  }
  return null;
}

export function readTuiState(screen: string): TuiState {
  const rows = screen.split('\n');
  const box = findInputBox(rows);
  if (box) {
    // Only claude's own chrome counts. Chat text above the box may quote any of
    // these phrases, and text inside the box is whatever is typed / suggested.
    const footer = rows.slice(box.bottom + 1);
    const status = rows.slice(0, box.top).filter((r) => r.trim()).slice(-8);
    return {
      hasInputBox: true,
      running: footer.some((r) => INTERRUPT_HINT.test(r)) || status.some((r) => SPINNER_WITH_HINT.test(r)),
      menuUp: false,
    };
  }
  // No input box: a menu / dialog replaced it, or claude is still drawing.
  const bottomRows = rows.filter((r) => r.trim()).slice(-12);
  const squished = bottomRows.join('').toLowerCase().replace(/\s+/g, '');
  return {
    hasInputBox: false,
    running: bottomRows.some((r) => INTERRUPT_HINT.test(r)),
    menuUp:
      squished.includes('entertoselect') ||
      squished.includes('entertoconfirm') ||
      squished.includes('ctrl-gtoedit') ||
      squished.includes('shift+tabtoapprove') ||
      bottomRows.some((r) => /^\s*[│|]?\s*❯\s*\d+\./.test(r)),
  };
}
