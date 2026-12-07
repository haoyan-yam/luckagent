import type * as http from 'node:http';
import { jsonResponse, parseJsonBody } from './helpers.js';
import type { RouteContext } from './types.js';
import { getCrossCaller, isBotReachableBy } from '../cross-caller.js';

export async function handleTaskRoutes(
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: string,
): Promise<boolean> {
  const { registry, scheduler, logger, peerManager, asyncTaskStore, circuitBreaker, budgetManager } = ctx;
  // Set only when the caller authenticated with a luckagent-core Bearer rather
  // than the local secret; such callers are scoped below.
  const crossCaller = getCrossCaller(req);

  // GET /api/talk/:taskId — async task status
  if (method === 'GET' && url.startsWith('/api/talk/')) {
    const taskId = url.slice('/api/talk/'.length).split('?')[0];
    if (!taskId) {
      jsonResponse(res, 400, { error: 'Missing taskId' });
      return true;
    }
    const task = asyncTaskStore.get(taskId);
    // A core-verified caller may only read tasks it submitted itself.
    if (!task || (crossCaller && task.ownerCredentialId !== crossCaller.credentialId)) {
      jsonResponse(res, 404, { error: 'Task not found' });
      return true;
    }
    jsonResponse(res, 200, {
      taskId: task.id,
      status: task.status,
      botName: task.botName,
      chatId: task.chatId,
      createdAt: new Date(task.createdAt).toISOString(),
      completedAt: task.completedAt ? new Date(task.completedAt).toISOString() : undefined,
      result: task.result,
    });
    return true;
  }

  // POST /api/talk (primary) + POST /api/tasks (deprecated alias)
  if (method === 'POST' && (url === '/api/talk' || url === '/api/tasks')) {
    const body = await parseJsonBody(req);
    const rawBotName = body.botName as string;
    const chatId = body.chatId as string;
    const prompt = (typeof body.prompt === 'string' && body.prompt.trim())
      ? body.prompt as string
      : (body.content as string);
    const sendCards = body.sendCards as boolean | undefined;
    const asyncMode = body.async === true;
    const callbackChatId = body.callbackChatId as string | undefined;
    const callbackBotName = body.callbackBotName as string | undefined;

    if (!rawBotName || !chatId || !prompt) {
      jsonResponse(res, 400, { error: 'Missing required fields: botName, chatId, prompt or content' });
      return true;
    }

    // Parse qualified name: "peerName/botName" or just "botName"
    let targetPeerName: string | undefined;
    let botName: string;
    if (rawBotName.includes('/')) {
      const parts = rawBotName.split('/');
      targetPeerName = parts[0];
      botName = parts.slice(1).join('/');
    } else {
      botName = rawBotName;
    }

    if (crossCaller) {
      // A core-verified caller may only drive bots on THIS bridge that core
      // lists for it (public, its owner's, or allow-listed) — never a hidden
      // bot, and never a peer hop that would re-sign the call with this
      // bridge's own credentials.
      if (targetPeerName || !registry.get(botName)) {
        jsonResponse(res, 404, { error: `Bot not found: ${rawBotName}` });
        return true;
      }
      if (!(await isBotReachableBy(crossCaller, botName, logger))) {
        logger.warn({ botName, callerCredentialId: crossCaller.credentialId, callerOwner: crossCaller.ownerName }, 'cross-bridge talk to a bot the caller cannot see — rejected');
        jsonResponse(res, 404, { error: `Bot not found: ${rawBotName}` });
        return true;
      }
      if (callbackBotName && (!registry.get(callbackBotName) || !(await isBotReachableBy(crossCaller, callbackBotName, logger)))) {
        jsonResponse(res, 404, { error: `Callback bot not found: ${callbackBotName}` });
        return true;
      }
    }

    // If targeting a specific peer, skip local lookup
    if (targetPeerName) {
      if (!peerManager) {
        jsonResponse(res, 404, { error: `No peers configured, cannot resolve: ${rawBotName}` });
        return true;
      }
      const peerMatch = peerManager.findBotOnPeer(targetPeerName, botName);
      if (!peerMatch) {
        jsonResponse(res, 404, { error: `Bot not found on peer "${targetPeerName}": ${botName}` });
        return true;
      }
      logger.info({ botName, peerName: targetPeerName, chatId, promptLength: prompt.length }, 'Forwarding talk to peer (qualified)');
      try {
        const result = await peerManager.forwardTask(peerMatch.peer, { botName, chatId, prompt, sendCards });
        const statusCode = (result as any).success === false ? 500 : 200;
        jsonResponse(res, statusCode, result);
      } catch (err: any) {
        logger.error({ err, botName, peerName: targetPeerName }, 'Peer forwarding failed');
        jsonResponse(res, 502, { error: `Peer forwarding failed: ${err.message}` });
      }
      return true;
    }

    // Try local registry first
    const bot = registry.get(botName);
    if (bot) {
      // Circuit breaker check
      if (!circuitBreaker.isAvailable(botName)) {
        jsonResponse(res, 503, { error: `Bot "${botName}" is temporarily unavailable (circuit open)` });
        return true;
      }

      // Budget check
      const budgetCheck = budgetManager.canAcceptTask(botName);
      if (!budgetCheck.allowed) {
        jsonResponse(res, 429, { error: budgetCheck.reason });
        return true;
      }

      logger.info({ botName, chatId, promptLength: prompt.length, asyncMode }, 'API talk request');

      // Async mode: accept immediately, execute in background
      if (asyncMode) {
        const asyncTask = asyncTaskStore.create({
          botName, chatId, prompt, callbackChatId, callbackBotName,
          ownerCredentialId: crossCaller?.credentialId,
        });

        (async () => {
          asyncTaskStore.update(asyncTask.id, { status: 'running' });
          try {
            const result = await bot.bridge.executeApiTask({
              prompt, chatId, userId: 'api', sendCards: sendCards ?? true,
            });
            asyncTaskStore.update(asyncTask.id, {
              status: result.success ? 'completed' : 'failed',
              completedAt: Date.now(),
              result: {
                success: result.success,
                responseText: result.responseText,
                costUsd: result.costUsd,
                durationMs: result.durationMs,
                error: result.error,
              },
            });

            if (result.success) {
              circuitBreaker.recordSuccess(botName);
            } else {
              circuitBreaker.recordFailure(botName);
            }
            // Cost is charged to the budget via the bridge's activity event (http-server).

            // Send callback if configured. Its own failure is recorded on the
            // task but never rewrites the task's outcome (which is final above)
            // or counts against the target bot's circuit breaker.
            if (callbackChatId && callbackBotName) {
              const callbackBot = registry.get(callbackBotName);
              if (callbackBot) {
                const summary = result.responseText?.slice(0, 500) || 'Task completed';
                try {
                  await callbackBot.bridge.executeApiTask({
                    prompt: `[Async task callback] Bot "${botName}" finished a task. Result: ${summary}`,
                    chatId: callbackChatId,
                    userId: 'system',
                    sendCards: true,
                    maxTurns: 1,
                  });
                } catch (cbErr: any) {
                  logger.warn({ err: cbErr, taskId: asyncTask.id, callbackBotName }, 'Async task: callback delivery failed (task result kept)');
                  asyncTaskStore.update(asyncTask.id, { callbackError: String(cbErr?.message || cbErr) });
                }
              }
            }
          } catch (err: any) {
            circuitBreaker.recordFailure(botName);
            asyncTaskStore.update(asyncTask.id, {
              status: 'failed',
              completedAt: Date.now(),
              result: { success: false, responseText: '', error: err.message },
            });
          }
        })();

        jsonResponse(res, 202, {
          taskId: asyncTask.id,
          status: 'accepted',
          message: 'Task accepted for async execution',
        });
        return true;
      }

      // Sync mode
      const result = await bot.bridge.executeApiTask({
        prompt,
        chatId,
        userId: 'api',
        sendCards: sendCards ?? true,
      });

      if (result.success) {
        circuitBreaker.recordSuccess(botName);
      } else {
        circuitBreaker.recordFailure(botName);
      }
      // Cost is charged to the budget via the bridge's activity event (http-server).

      jsonResponse(res, result.success ? 200 : 500, result);
      return true;
    }

    // Bot not found locally — check peers
    const origin = req.headers['x-luckagent-origin'];
    if (!origin && peerManager) {
      const peerMatch = peerManager.findBotPeer(botName);
      if (peerMatch) {
        logger.info({ botName, peerName: peerMatch.peer.name, peerUrl: peerMatch.peer.url, chatId, promptLength: prompt.length }, 'Forwarding talk to peer');
        try {
          const result = await peerManager.forwardTask(peerMatch.peer, { botName, chatId, prompt, sendCards });
          const statusCode = (result as any).success === false ? 500 : 200;
          jsonResponse(res, statusCode, result);
        } catch (err: any) {
          logger.error({ err, botName, peerUrl: peerMatch.peer.url }, 'Peer forwarding failed');
          jsonResponse(res, 502, { error: `Peer forwarding failed: ${err.message}` });
        }
        return true;
      }
    }

    jsonResponse(res, 404, { error: `Bot not found: ${botName}` });
    return true;
  }

  // POST /api/schedule
  if (method === 'POST' && url === '/api/schedule') {
    const body = await parseJsonBody(req);
    const botName = body.botName as string;
    const chatId = body.chatId as string;
    const prompt = body.prompt as string;
    const cronExpr = body.cronExpr as string | undefined;
    const delaySeconds = body.delaySeconds as number | undefined;
    const sendCards = body.sendCards as boolean | undefined;
    const label = body.label as string | undefined;
    const timezone = body.timezone as string | undefined;

    if (!botName || !chatId || !prompt) {
      jsonResponse(res, 400, { error: 'Missing required fields: botName, chatId, prompt' });
      return true;
    }

    const bot = registry.get(botName);
    if (!bot) {
      jsonResponse(res, 404, { error: `Bot not found: ${botName}` });
      return true;
    }

    if (cronExpr) {
      // Same bot + same label duplicates are almost always a double-click or
      // a stale admin page — reject explicitly instead of silently stacking
      // two identical digests.
      if (label) {
        const dup = scheduler.listRecurringTasks().find(
          (r) => r.botName === botName && r.label === label && r.status !== 'cancelled',
        );
        if (dup) {
          jsonResponse(res, 409, { error: `已存在同名周期任务（label: ${label}，id: ${dup.id}）——请先修改或删除它`, existingId: dup.id });
          return true;
        }
      }
      let recurring;
      try {
        recurring = scheduler.scheduleRecurring({
          botName, chatId, prompt, cronExpr, timezone, sendCards, label,
        });
      } catch (err: any) {
        jsonResponse(res, 400, { error: `无效的 cron 表达式、时区或参数: ${err?.message || err}` });
        return true;
      }
      jsonResponse(res, 201, {
        id: recurring.id, type: 'recurring', botName: recurring.botName,
        chatId: recurring.chatId, prompt: recurring.prompt, cronExpr: recurring.cronExpr,
        timezone: recurring.timezone, nextExecuteAt: new Date(recurring.nextExecuteAt).toISOString(),
        sendCards: recurring.sendCards, label: recurring.label, status: recurring.status,
      });
    } else if (typeof delaySeconds === 'number' && delaySeconds > 0) {
      const task = scheduler.scheduleTask({ botName, chatId, prompt, delaySeconds, sendCards, label });
      jsonResponse(res, 201, {
        id: task.id, type: 'one-time', botName: task.botName, chatId: task.chatId,
        prompt: task.prompt, executeAt: new Date(task.executeAt).toISOString(),
        sendCards: task.sendCards, label: task.label, status: task.status,
      });
    } else {
      jsonResponse(res, 400, { error: 'Provide either cronExpr (recurring) or delaySeconds (one-time, positive number)' });
    }
    return true;
  }

  // GET /api/schedule
  if (method === 'GET' && url === '/api/schedule') {
    const tasks = scheduler.listTasks().map((t) => ({
      id: t.id, type: 'one-time', botName: t.botName, chatId: t.chatId,
      prompt: t.prompt, executeAt: new Date(t.executeAt).toISOString(),
      sendCards: t.sendCards, label: t.label, status: t.status, createdAt: new Date(t.createdAt).toISOString(),
    }));
    const recurringTasks = scheduler.listRecurringTasks().map((r) => ({
      id: r.id, type: 'recurring', botName: r.botName, chatId: r.chatId,
      prompt: r.prompt, cronExpr: r.cronExpr, timezone: r.timezone,
      nextExecuteAt: new Date(r.nextExecuteAt).toISOString(),
      lastExecutedAt: r.lastExecutedAt ? new Date(r.lastExecutedAt).toISOString() : null,
      sendCards: r.sendCards, label: r.label, status: r.status, createdAt: new Date(r.createdAt).toISOString(),
    }));
    jsonResponse(res, 200, { tasks, recurringTasks });
    return true;
  }

  // POST /api/schedule/:id/pause
  if (method === 'POST' && /^\/api\/schedule\/[^/]+\/pause$/.test(url)) {
    const id = url.split('/')[3];
    const paused = scheduler.pauseRecurring(id);
    jsonResponse(res, paused ? 200 : 404, paused ? { id, status: 'paused' } : { error: `Recurring task not found or not pausable: ${id}` });
    return true;
  }

  // POST /api/schedule/:id/resume
  if (method === 'POST' && /^\/api\/schedule\/[^/]+\/resume$/.test(url)) {
    const id = url.split('/')[3];
    const resumed = scheduler.resumeRecurring(id);
    if (resumed) {
      const recurring = scheduler.getRecurringTask(id);
      jsonResponse(res, 200, { id, status: 'active', nextExecuteAt: recurring ? new Date(recurring.nextExecuteAt).toISOString() : null });
    } else {
      jsonResponse(res, 404, { error: `Recurring task not found or not resumable: ${id}` });
    }
    return true;
  }

  // PATCH /api/schedule/:id
  if (method === 'PATCH' && url.startsWith('/api/schedule/')) {
    const id = url.slice('/api/schedule/'.length);
    if (!id) {
      jsonResponse(res, 400, { error: 'Missing task ID' });
      return true;
    }

    const body = await parseJsonBody(req);

    const updated = scheduler.updateTask(id, {
      prompt: body.prompt as string | undefined,
      delaySeconds: body.delaySeconds as number | undefined,
      label: body.label as string | undefined,
      sendCards: body.sendCards as boolean | undefined,
    });

    if (updated) {
      jsonResponse(res, 200, {
        id: updated.id, type: 'one-time', botName: updated.botName, chatId: updated.chatId,
        prompt: updated.prompt, executeAt: new Date(updated.executeAt).toISOString(),
        sendCards: updated.sendCards, label: updated.label, status: updated.status,
      });
      return true;
    }

    let updatedRecurring;
    try {
      updatedRecurring = scheduler.updateRecurring(id, {
        prompt: body.prompt as string | undefined,
        cronExpr: body.cronExpr as string | undefined,
        timezone: body.timezone as string | undefined,
        label: body.label as string | undefined,
        sendCards: body.sendCards as boolean | undefined,
      });
    } catch (err: any) {
      jsonResponse(res, 400, { error: `无效的 cron 表达式或时区: ${err?.message || err}` });
      return true;
    }

    if (updatedRecurring) {
      jsonResponse(res, 200, {
        id: updatedRecurring.id, type: 'recurring', botName: updatedRecurring.botName,
        chatId: updatedRecurring.chatId, prompt: updatedRecurring.prompt,
        cronExpr: updatedRecurring.cronExpr, timezone: updatedRecurring.timezone,
        nextExecuteAt: new Date(updatedRecurring.nextExecuteAt).toISOString(),
        sendCards: updatedRecurring.sendCards, label: updatedRecurring.label, status: updatedRecurring.status,
      });
      return true;
    }

    jsonResponse(res, 404, { error: `Task not found or not updatable: ${id}` });
    return true;
  }

  // DELETE /api/schedule/:id
  if (method === 'DELETE' && url.startsWith('/api/schedule/')) {
    const id = url.slice('/api/schedule/'.length);
    if (!id) {
      jsonResponse(res, 400, { error: 'Missing task ID' });
      return true;
    }

    const cancelled = scheduler.cancelTask(id);
    if (cancelled) {
      jsonResponse(res, 200, { id, type: 'one-time', status: 'cancelled' });
      return true;
    }

    const cancelledRecurring = scheduler.cancelRecurring(id);
    if (cancelledRecurring) {
      jsonResponse(res, 200, { id, type: 'recurring', status: 'cancelled' });
      return true;
    }

    jsonResponse(res, 404, { error: `Task not found or not cancellable: ${id}` });
    return true;
  }

  return false;
}
