/**
 * End-to-end: real TaskScheduler + real MessageBridge (only the model turn is
 * faked). Replays the 2026-11-25 incident — an 11:00 daily report holding the
 * chat while an 11:00 reminder fires — on real timers with short durations.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.SESSION_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-bridge-e2e-'));

const { TaskScheduler } = await import('../src/scheduler/task-scheduler.js');
const { MessageBridge } = await import('../src/bridge/message-bridge.js');
import type { BotRegistry } from '../src/api/bot-registry.js';

const PERSIST_FILE = path.join(process.env.SESSION_STORE_DIR!, 'scheduled-tasks.json');
const quiet: any = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };

function setup() {
  const notices: Array<{ title: string; content: string }> = [];
  const sender = {
    async sendCard() { return 'card-1'; },
    async updateCard() { return true; },
    async sendTextNotice(_c: string, title: string, content: string) { notices.push({ title, content }); },
    async sendText() {},
    async sendImageFile() { return true; },
    async sendLocalFile() { return true; },
    async downloadImage() { return false; },
    async downloadFile() { return false; },
  };
  const bridge = new MessageBridge({
    name: 'e2e-bot', engine: 'claude',
    claude: { defaultWorkingDirectory: '/tmp', outputsBaseDir: '/tmp/luckagent-test-outputs', downloadsDir: '/tmp/luckagent-test-downloads', backend: 'pty' },
    persistentExecutor: { enabled: true },
  } as any, quiet, sender as any) as any;

  const started: Array<{ tag: string; at: number }> = [];
  const gates = new Map<string, () => void>();
  bridge.runOneTurn = vi.fn(async (_c: string, _e: string, o: { prompt: string }) => {
    const tag = o.prompt.includes('REPORT') ? 'REPORT' : o.prompt.includes('REMINDER') ? 'REMINDER' : 'USER';
    started.push({ tag, at: Date.now() });
    const gate = tag === 'REPORT' ? new Promise<void>((r) => gates.set(tag, r)) : Promise.resolve();
    return {
      stream: (async function* () { await gate; yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's', total_cost_usd: 0 }; })(),
      finish() {}, sendAnswer() {}, resolveQuestion() {},
    };
  });

  const bot = { bridge, sender, config: {} };
  const registry = { get: () => bot, list: () => [] } as unknown as BotRegistry;
  const scheduler = new TaskScheduler(registry, quiet);
  return { bridge, scheduler, notices, started, release: (t: string) => gates.get(t)?.(), hasGate: (t: string) => gates.has(t) };
}

const status = (id: string) => JSON.parse(fs.readFileSync(PERSIST_FILE, 'utf-8')).tasks.find((t: any) => t.id === id)?.status;

afterEach(() => {
  delete process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS;
  try { fs.unlinkSync(PERSIST_FILE); } catch { /* ignore */ }
});

describe('scheduler × bridge end-to-end', () => {
  it('incident replay: the reminder runs right after the report instead of being dropped', async () => {
    const { bridge, scheduler, notices, started, release, hasGate } = setup();
    const report = scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_sams', prompt: 'REPORT daily', delaySeconds: 0, sendCards: true });
    await vi.waitFor(() => expect(hasGate('REPORT')).toBe(true));
    const reminder = scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_sams', prompt: '【报价提醒】REMINDER', delaySeconds: 0, sendCards: true });
    await vi.waitFor(() => expect(status(reminder.id)).toBe('waiting'));

    // A user message arrives after the reminder → must run after it
    await bridge.handleMessage({ messageId: 'om_u', chatId: 'oc_sams', chatType: 'group', userId: 'ou_kk', text: 'USER question' });

    await new Promise((r) => setTimeout(r, 300)); // report keeps running
    expect(started.map((s) => s.tag)).toEqual(['REPORT']);
    const releasedAt = Date.now();
    release('REPORT');

    await vi.waitFor(() => expect(status(reminder.id)).toBe('completed'));
    expect(status(report.id)).toBe('completed');
    await vi.waitFor(() => expect(started.map((s) => s.tag)).toEqual(['REPORT', 'REMINDER', 'USER']));
    expect(started[1].at - releasedAt).toBeLessThan(500); // queue hand-off, not a poll; 500ms absorbs slow CI runners
    expect(notices.some((n) => n.title.includes('定时任务没能执行'))).toBe(false);
    scheduler.destroy();
    bridge.destroy();
  });

  it('still gives up after the wait budget, with a Chinese notice, and never runs late', async () => {
    process.env.LUCKAGENT_SCHEDULE_MAX_WAIT_MS = '200';
    const { bridge, scheduler, notices, started, release, hasGate } = setup();
    scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_x', prompt: 'REPORT long', delaySeconds: 0, sendCards: true });
    await vi.waitFor(() => expect(hasGate('REPORT')).toBe(true));
    const reminder = scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_x', prompt: '【报价提醒】REMINDER', delaySeconds: 0, sendCards: true });

    await vi.waitFor(() => expect(status(reminder.id)).toBe('failed'), { timeout: 2000 });
    const n = notices.find((x) => x.title === '⏰ 定时任务没能执行');
    expect(n?.content).toContain('报价提醒');
    expect(n?.content).toContain('前面还有 1 个任务');

    release('REPORT');
    await new Promise((r) => setTimeout(r, 100));
    expect(started.map((s) => s.tag)).toEqual(['REPORT']);
    scheduler.destroy();
    bridge.destroy();
  });

  it('/stop during the report keeps the reminder, which then runs', async () => {
    const { bridge, scheduler, notices, started, release, hasGate } = setup();
    scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_y', prompt: 'REPORT long', delaySeconds: 0, sendCards: true });
    await vi.waitFor(() => expect(hasGate('REPORT')).toBe(true));
    const reminder = scheduler.scheduleTask({ botName: 'e2e-bot', chatId: 'oc_y', prompt: '【报价提醒】REMINDER', delaySeconds: 0, sendCards: true });
    await vi.waitFor(() => expect(status(reminder.id)).toBe('waiting'));

    await bridge.handleMessage({ messageId: 'om_s', chatId: 'oc_y', chatType: 'group', userId: 'ou_kk', text: '/stop' });
    expect(notices.find((x) => x.title === '🛑 Stopped')?.content).toContain('定时任务');
    release('REPORT'); // aborted stream winds down
    await vi.waitFor(() => expect(status(reminder.id)).toBe('completed'));
    expect(started.map((s) => s.tag)).toEqual(['REPORT', 'REMINDER']);
    scheduler.destroy();
    bridge.destroy();
  });
});
