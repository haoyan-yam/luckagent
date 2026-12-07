import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as http from 'node:http';

/**
 * The HTTP auth gate end to end, on a real listening server: public health,
 * 401 without / with a wrong secret, 200 with the right one, and the
 * failed-auth lockout hitting only the misbehaving local client.
 */
const SECRET = 'test-secret'; // deliberately low-entropy: not a real key
let server: http.Server;
let base: string;
let home: string;
const prevHome = process.env.HOME;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'http-auth-home-'));
  process.env.HOME = home; // TeamManager / BudgetManager write under ~/.luckagent
  process.env.LUCKAGENT_RATE_LIMIT_AUTH_FAILS = '3';
  const { startApiServer } = await import('../src/api/http-server.js');
  const logger = { info() {}, warn() {}, error(...a: unknown[]) { if (process.env.DEBUG_AUTH_TEST) console.log('ERR', a); }, debug() {}, child() { return logger; } } as any;
  server = startApiServer({
    port: 0,
    secret: SECRET,
    registry: { listRegistered: () => [], get: () => undefined, list: () => [] } as any,
    scheduler: { listTasks: () => [], listRecurringTasks: () => [], taskCount: () => 0, recurringTaskCount: () => 0 } as any,
    logger,
  });
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  process.env.HOME = prevHome;
  delete process.env.LUCKAGENT_RATE_LIMIT_AUTH_FAILS;
  fs.rmSync(home, { recursive: true, force: true });
});

const get = (p: string, token?: string) =>
  fetch(base + p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

describe('bridge HTTP auth gate', () => {
  it('health is public; everything else needs the secret', async () => {
    expect((await get('/api/health')).status).toBe(200);
    expect((await get('/api/status')).status).toBe(401);
    expect((await get('/api/status', 'wrong')).status).toBe(401);
    expect((await get('/api/status', SECRET)).status).toBe(200);
    expect((await get('/admin/api/overview')).status).toBe(401);
  });

  it('a local client with a stale secret locks only itself out', async () => {
    for (let i = 0; i < 3; i++) await get('/api/status', 'stale-secret');
    expect((await get('/api/status', 'stale-secret')).status).toBe(429);
    expect((await get('/api/status', SECRET)).status).toBe(200);
  });
});
