import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import type * as http from 'node:http';
import { handleTaskRoutes } from '../src/api/routes/task-routes.js';
import { setCrossCaller, type CrossCaller } from '../src/api/cross-caller.js';
import { AsyncTaskStore } from '../src/api/async-task-store.js';
import { resolveRelayTarget } from '../src/api/http-server.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

function fakeReq(method: string, url: string, body?: unknown): http.IncomingMessage {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = {};
  if (body !== undefined) (req as any).end(JSON.stringify(body));
  else (req as any).end();
  return req;
}

function fakeRes(): http.ServerResponse & { statusCode: number; body: any } {
  const res: any = { statusCode: 0, body: undefined };
  res.writeHead = (status: number) => { res.statusCode = status; return res; };
  res.end = (data?: string) => { res.body = data ? JSON.parse(data) : undefined; };
  res.setHeader = () => {};
  return res;
}

const stores: AsyncTaskStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.destroy(); });

function makeCtx(localBots: string[]) {
  const executeApiTask = vi.fn(async () => ({ success: true, responseText: 'ok' }));
  const asyncTaskStore = new AsyncTaskStore();
  stores.push(asyncTaskStore);
  const ctx: any = {
    registry: { get: (name: string) => (localBots.includes(name) ? { bridge: { executeApiTask } } : undefined) },
    logger,
    peerManager: {
      findBotOnPeer: vi.fn(() => ({ peer: { name: 'p', url: 'http://peer' } })),
      findBotPeer: vi.fn(() => ({ peer: { name: 'p', url: 'http://peer' } })),
      forwardTask: vi.fn(async () => ({ success: true })),
    },
    asyncTaskStore,
    circuitBreaker: { isAvailable: () => true, recordSuccess: vi.fn(), recordFailure: vi.fn() },
    budgetManager: { canAcceptTask: () => ({ allowed: true }) },
  };
  return { ctx, executeApiTask, asyncTaskStore };
}

const bob: CrossCaller = {
  credentialId: 'cred-bob', ownerName: 'bob', botName: 'bob-bot', role: 'member', authHeader: 'Bearer bob',
};

/** luckagent-core `GET /api/agents` as seen by bob: only `public-bot`. */
function stubCoreAgents(visibleToCaller: string[]) {
  const fetchMock = vi.fn(async (url: string) => {
    expect(url).toBe('http://core.test/api/agents');
    return new Response(JSON.stringify({ agents: visibleToCaller.map((botName) => ({ botName })) }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function talk(ctx: any, body: unknown, caller?: CrossCaller) {
  const req = fakeReq('POST', '/api/talk', body);
  if (caller) setCrossCaller(req, caller);
  const res = fakeRes();
  await handleTaskRoutes(ctx, req, res, 'POST', '/api/talk');
  return res;
}

describe('POST /api/talk — callers verified via luckagent-core are scoped', () => {
  beforeEach(() => { process.env.LUCKAGENT_CORE_URL = 'http://core.test'; });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.LUCKAGENT_CORE_URL;
  });

  it('runs a local bot that core lists for the caller', async () => {
    stubCoreAgents(['public-bot']);
    const { ctx, executeApiTask } = makeCtx(['public-bot', 'hidden-bot']);
    const res = await talk(ctx, { botName: 'public-bot', chatId: 'oc_1', prompt: 'hi' }, bob);
    expect(res.statusCode).toBe(200);
    expect(executeApiTask).toHaveBeenCalledOnce();
  });

  it('refuses a local bot core does not list for the caller (hidden) — 404, nothing runs', async () => {
    stubCoreAgents(['public-bot']);
    const { ctx, executeApiTask } = makeCtx(['public-bot', 'hidden-bot']);
    const res = await talk(ctx, { botName: 'hidden-bot', chatId: 'oc_1', prompt: 'hi' }, bob);
    expect(res.statusCode).toBe(404);
    expect(executeApiTask).not.toHaveBeenCalled();
  });

  it('fails closed when core cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const { ctx, executeApiTask } = makeCtx(['public-bot']);
    const res = await talk(ctx, { botName: 'public-bot', chatId: 'oc_1', prompt: 'hi' }, bob);
    expect(res.statusCode).toBe(404);
    expect(executeApiTask).not.toHaveBeenCalled();
  });

  it('never forwards to a peer on behalf of a core-verified caller', async () => {
    stubCoreAgents(['public-bot', 'remote-bot']);
    const { ctx } = makeCtx(['public-bot']);
    const qualified = await talk(ctx, { botName: 'p/remote-bot', chatId: 'oc_1', prompt: 'hi' }, bob);
    const fallback = await talk(ctx, { botName: 'remote-bot', chatId: 'oc_1', prompt: 'hi' }, bob);
    expect(qualified.statusCode).toBe(404);
    expect(fallback.statusCode).toBe(404);
    expect(ctx.peerManager.forwardTask).not.toHaveBeenCalled();
  });

  it('refuses an async callback onto a bot the caller cannot see', async () => {
    stubCoreAgents(['public-bot']);
    const { ctx, executeApiTask } = makeCtx(['public-bot', 'hidden-bot']);
    const res = await talk(ctx, {
      botName: 'public-bot', chatId: 'oc_1', prompt: 'hi', async: true,
      callbackBotName: 'hidden-bot', callbackChatId: 'oc_2',
    }, bob);
    expect(res.statusCode).toBe(404);
    expect(executeApiTask).not.toHaveBeenCalled();
  });

  it('local-secret callers are not scoped (no core lookup, peers allowed)', async () => {
    const fetchMock = stubCoreAgents([]);
    const { ctx, executeApiTask } = makeCtx(['hidden-bot']);
    const local = await talk(ctx, { botName: 'hidden-bot', chatId: 'oc_1', prompt: 'hi' });
    expect(local.statusCode).toBe(200);
    expect(executeApiTask).toHaveBeenCalledOnce();
    const peer = await talk(ctx, { botName: 'p/remote-bot', chatId: 'oc_1', prompt: 'hi' });
    expect(peer.statusCode).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('GET /api/talk/:id — a core-verified caller only sees its own async tasks', async () => {
    const { ctx, asyncTaskStore } = makeCtx([]);
    const mine = asyncTaskStore.create({ botName: 'b', chatId: 'c', prompt: 'p', ownerCredentialId: 'cred-bob' });
    const theirs = asyncTaskStore.create({ botName: 'b', chatId: 'c', prompt: 'p', ownerCredentialId: 'cred-alice' });
    const local = asyncTaskStore.create({ botName: 'b', chatId: 'c', prompt: 'p' });

    const get = async (id: string, caller?: CrossCaller) => {
      const req = fakeReq('GET', `/api/talk/${id}`);
      if (caller) setCrossCaller(req, caller);
      const res = fakeRes();
      await handleTaskRoutes(ctx, req, res, 'GET', `/api/talk/${id}`);
      return res.statusCode;
    };
    expect(await get(mine.id, bob)).toBe(200);
    expect(await get(theirs.id, bob)).toBe(404);
    expect(await get(local.id, bob)).toBe(404);
    // The local secret still reads everything.
    expect(await get(theirs.id)).toBe(200);
  });
});

describe('resolveRelayTarget — relayed inbox messages run only on their addressed bot', () => {
  it('uses targetBot and the content prompt/chatId', () => {
    expect(resolveRelayTarget({
      targetBot: 'public-bot', chatId: 'oc_x',
      content: JSON.stringify({ botName: 'public-bot', chatId: 'oc_y', prompt: 'do it', sendCards: false }),
    })).toEqual({ botName: 'public-bot', prompt: 'do it', chatId: 'oc_y', sendCards: false });
  });

  it('drops a message whose content names a different bot', () => {
    expect(resolveRelayTarget({
      targetBot: 'public-bot', chatId: 'oc_x',
      content: JSON.stringify({ botName: 'hidden-bot', chatId: 'oc_y', prompt: 'do it' }),
    })).toBeNull();
  });

  it('plain-text content runs on targetBot', () => {
    expect(resolveRelayTarget({ targetBot: 'public-bot', chatId: '', content: 'hello' }))
      .toEqual({ botName: 'public-bot', prompt: 'hello', chatId: 'agent-inbox-public-bot', sendCards: true });
  });
});

describe('async /api/talk — a failing callback does not rewrite the result', () => {
  it('task stays completed, breaker records success, callback error is noted', async () => {
    const { ctx, executeApiTask, asyncTaskStore } = makeCtx(['worker', 'caller']);
    executeApiTask
      .mockImplementationOnce(async () => ({ success: true, responseText: 'done' }))
      .mockImplementationOnce(async () => { throw new Error('callback chat gone'); });
    const res = await talk(ctx, { botName: 'worker', chatId: 'c', prompt: 'p', async: true, callbackBotName: 'caller', callbackChatId: 'cc' });
    expect(res.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 20));
    const task = asyncTaskStore.get(res.body.taskId)!;
    expect(task.status).toBe('completed');
    expect(task.result?.success).toBe(true);
    expect((task as any).callbackError).toMatch(/callback chat gone/);
    expect(ctx.circuitBreaker.recordFailure).not.toHaveBeenCalled();
  });
});
