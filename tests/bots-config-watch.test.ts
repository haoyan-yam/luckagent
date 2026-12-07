import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { watchAgentTeamsConfig } from '../src/api/http-server.js';
import { writeBotsConfig } from '../src/api/bots-config-writer.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('bots.json hot reload survives atomic saves', () => {
  it('reloads after the first AND the second admin-console save', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-watch-'));
    const file = path.join(dir, 'bots.json');
    fs.writeFileSync(file, JSON.stringify({ feishuBots: [] }));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
    const watcher = watchAgentTeamsConfig({ botsConfigPath: file, store: { reconcileTeams: vi.fn() } as any, logger })!;
    const reloads = () => logger.info.mock.calls.length + logger.warn.mock.calls.length;
    try {
      await wait(100);
      writeBotsConfig(file, { feishuBots: [] } as any);
      await wait(600);
      const afterFirst = reloads();
      expect(afterFirst).toBeGreaterThan(0);
      writeBotsConfig(file, { feishuBots: [] } as any);
      await wait(600);
      expect(reloads()).toBeGreaterThan(afterFirst);
    } finally {
      watcher.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
