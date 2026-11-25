export const MAX_QUEUE_SIZE = 5;
/** Per-chat cap on scheduled tasks waiting in the queue (separate from user messages). */
export const MAX_SCHEDULED_QUEUE_SIZE = 10;
export const IDLE_TIMEOUT_MS = 60 * 60 * 1000;
export const SPONTANEOUS_COALESCE_MS = 30 * 1000;
export const SPONTANEOUS_SNIPPET_MAX_CHARS = 4000;
export const SPONTANEOUS_BODY_MAX_CHARS = 12000;
export const FINAL_CARD_RETRIES = 3;
export const FINAL_CARD_BASE_DELAY_MS = 2000;
export const TASK_TIMEOUT_MESSAGE = 'Task timed out (24 hour limit)';
export const IDLE_TIMEOUT_MESSAGE = 'Task aborted: no activity for 1 hour';
export const BATCH_DEBOUNCE_MS = 2000;
export const DEFAULT_IMAGE_TEXT = '请分析这张图片';
export const DEFAULT_FILE_TEXT = '请分析这个文件';
