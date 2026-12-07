import * as fsPromises from 'node:fs/promises';
import type { BotConfigBase } from '../config.js';
import type { CardState } from '../types.js';
import type { StreamProcessor, SessionManager } from '../engines/index.js';
import type { Logger } from '../utils/logger.js';
import type { IMessageSender } from './message-sender.interface.js';
import { FINAL_CARD_BASE_DELAY_MS, FINAL_CARD_RETRIES } from './bridge-constants.js';
import { createVoiceReplyOpus } from './voice-reply.js';
import { splitByBytes } from '../feishu/card-builder-utils.js';

/** Feishu text messages allow ~150 KB; stay well under and keep chunks readable. */
const TEXT_FALLBACK_CHUNK_BYTES = 12000;
const TEXT_FALLBACK_MAX_CHUNKS = 10;

export async function sendFinalCardWithRetry(opts: {
  sender: IMessageSender;
  config: BotConfigBase;
  logger: Logger;
  sessionManager: SessionManager;
  messageId: string;
  state: CardState;
  chatId?: string;
}): Promise<void> {
  const { sender, config, logger, sessionManager, messageId, state, chatId } = opts;

  if (chatId && (state.status === 'complete' || state.status === 'error')) {
    sessionManager.addUsage(chatId, state.totalTokens ?? 0, state.costUsd ?? 0, state.durationMs ?? 0);
    const session = sessionManager.getSession(chatId);
    state.sessionCostUsd = session.cumulativeCostUsd;
  }

  for (let attempt = 0; attempt < FINAL_CARD_RETRIES; attempt++) {
    const ok = await sender.updateCard(messageId, state);
    if (ok) {
      void sendVoiceReplyIfEnabled({ sender, config, logger, chatId, state });
      return;
    }
    const delay = FINAL_CARD_BASE_DELAY_MS * Math.pow(2, attempt);
    logger.warn({ attempt, delay, messageId }, 'Final card update failed, retrying');
    await new Promise((r) => setTimeout(r, delay));
  }

  if (chatId) {
    logger.error({ messageId, chatId }, 'All final card retries failed, sending text fallback');
    const statusEmoji = state.status === 'complete' ? '✅' : '❌';
    const body = state.responseText || state.errorMessage || 'Task finished';
    // Deliver the whole reply, not just its first 2000 characters — this path
    // is hit precisely when the reply was too big for a card.
    const chunks = splitByBytes(body, TEXT_FALLBACK_CHUNK_BYTES).slice(0, TEXT_FALLBACK_MAX_CHUNKS);
    for (let i = 0; i < chunks.length; i++) {
      const prefix = i === 0 ? `${statusEmoji} ` : '';
      const suffix = chunks.length > 1 ? `\n\n（${i + 1}/${chunks.length}）` : '';
      try {
        await sender.sendText(chatId, `${prefix}${chunks[i]}${suffix}`);
      } catch {
        // Last resort failed; the card path already logged the delivery failure.
        break;
      }
    }
  }
}

export async function sendVoiceReplyIfEnabled(opts: {
  sender: IMessageSender;
  config: BotConfigBase;
  logger: Logger;
  chatId: string | undefined;
  state: CardState;
}): Promise<void> {
  const { sender, config, logger, chatId, state } = opts;
  if (!chatId || state.status !== 'complete' || !state.responseText.trim() || !sender.sendAudioFile) return;

  const audio = await createVoiceReplyOpus(config, state.responseText, logger);
  if (!audio) return;
  try {
    const sent = await sender.sendAudioFile(chatId, audio.filePath, audio.fileName);
    if (!sent) {
      logger.warn({ chatId }, 'Voice reply audio send failed');
    }
  } catch (err) {
    logger.warn({ err, chatId }, 'Unhandled error while sending voice reply');
  } finally {
    await audio.cleanup().catch(() => {});
  }
}

export async function sendPlanContent(opts: {
  sender: IMessageSender;
  logger: Logger;
  chatId: string;
  processor: StreamProcessor;
}): Promise<void> {
  const { sender, logger, chatId, processor } = opts;
  let planContent = processor.getPlanContent() || '';
  if (!planContent.trim()) {
    const planPath = processor.getPlanFilePath();
    if (!planPath) return;
    try {
      planContent = await fsPromises.readFile(planPath, 'utf-8');
    } catch (err) {
      logger.warn({ err, planPath, chatId }, 'Failed to read plan file for display');
      return;
    }
  }
  if (!planContent.trim()) return;

  logger.info({ chatId }, 'Sending plan content to user');
  await sender.sendTextNotice(chatId, '📋 Plan', planContent, 'green');
}
