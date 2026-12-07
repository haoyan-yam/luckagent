import { afterEach, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import { call, startTestServer, type ServerKit } from './helpers.js';

let kit: ServerKit | undefined;

afterEach(async () => {
  await kit?.cleanup();
  kit = undefined;
});

/** Send a raw HTTP/1.1 request so the Host header reaches the server verbatim. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(request));
    let data = '';
    sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
    sock.setTimeout(5_000, () => { sock.destroy(); reject(new Error('timeout')); });
  });
}

describe('luckagent-core — hostile Host header', () => {
  it('an unauthenticated request with an unparsable Host neither crashes nor breaks later requests', async () => {
    kit = await startTestServer('bad-host');
    const reply = await rawRequest(
      kit.port,
      'GET /health HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n',
    );
    expect(reply).toMatch(/^HTTP\/1\.1 \d{3}/);

    // Server is still alive and serving.
    const health = await call(kit.baseUrl, 'GET', '/health', null);
    expect(health.status).toBe(200);
  });
});
