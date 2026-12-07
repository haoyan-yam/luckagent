import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { updateBot } from '../src/api/bots-config-writer.js';
import { unauthenticatedBrowserRisk } from '../src/api/http-server.js';

describe('updateBot — prototype pollution', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('a __proto__ key in the update body never reaches Object.prototype', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-proto-'));
    const file = path.join(dir, 'bots.json');
    fs.writeFileSync(file, JSON.stringify({ feishuBots: [{ name: 'a', feishuAppId: 'x', feishuAppSecret: 'y', claude: { model: 'm' } }] }));
    const body = JSON.parse('{"__proto__":{"polluted":true},"claude":{"__proto__":{"polluted2":true},"model":"n"},"constructor":{"prototype":{"polluted3":true}}}');
    expect(updateBot(file, 'a', body)).toBe(true);
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).polluted2).toBeUndefined();
    expect(({} as any).polluted3).toBeUndefined();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).feishuBots[0];
    expect(saved.claude.model).toBe('n');
  });
});

describe('unauthenticatedBrowserRisk (only applies with no API_SECRET)', () => {
  const req = (method: string, headers: Record<string, string>) =>
    ({ method, headers: { host: '127.0.0.1:9100', ...headers } }) as unknown as IncomingMessage;

  it('lets CLI / bot callers and the admin console through', () => {
    expect(unauthenticatedBrowserRisk(req('POST', { 'content-type': 'application/json', 'content-length': '10' }))).toBeNull();
    expect(unauthenticatedBrowserRisk(req('POST', { origin: 'http://localhost:9100', 'content-type': 'application/json', 'content-length': '2' }))).toBeNull();
    expect(unauthenticatedBrowserRisk(req('POST', {}))).toBeNull(); // body-less POST (pause/resume)
    expect(unauthenticatedBrowserRisk(req('GET', { host: 'localhost:9100' }))).toBeNull();
  });

  it('refuses a cross-site page, preflight-free bodies and DNS rebinding', () => {
    expect(unauthenticatedBrowserRisk(req('POST', { origin: 'https://evil.test', 'content-type': 'application/json', 'content-length': '2' }))).toBe('cross_origin');
    expect(unauthenticatedBrowserRisk(req('POST', { 'content-type': 'text/plain', 'content-length': '20' }))).toBe('non_json_body');
    expect(unauthenticatedBrowserRisk(req('POST', { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '5' }))).toBe('non_json_body');
    expect(unauthenticatedBrowserRisk(req('GET', { host: 'rebind.evil.test:9100' }))).toBe('non_loopback_host');
    expect(unauthenticatedBrowserRisk(req('POST', { origin: 'null', 'content-type': 'application/json', 'content-length': '2' }))).toBe('opaque_origin');
  });
});
