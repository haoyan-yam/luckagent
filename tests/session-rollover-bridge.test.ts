import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MessageBridge } from '../src/bridge/message-bridge.js';
import { _resetScanCache, transcriptPathFor } from '../src/bridge/session-rollover.js';
import type { BotConfigBase } from '../src/config.js';

/**
 * [design-note T] 桥接层编排：群消息入口与 API/定时任务入口共用 maybeRolloverSession。锁定：
 *   - 条件满足 → 清 sessionId、审计 session_rollover、交接块来自 SessionRegistry；
 *   - 条件不满足 → 原样 resume；
 *   - executeApiTask（定时日报/API 任务）也换新：runOneTurn 收到 freshSession=true 且 prompt 顶部是交接块；
 *   - 带 maxTurns 的受限回合（语音）不参与。
 */

const COMPACT_LINE = '{"type":"system","subtype":"compact_boundary","content":"Conversation compacted"}\n';
const H = 3_600_000;
const SID = '22222222-3333-4444-8555-666666666666';

let tmp: string;
let savedHome: string | undefined;
let savedStore: string | undefined;
const auditCalls: any[] = [];

const logger: any = {
  debug: () => {},
  info: (obj: any) => {
    if (obj && obj.audit === true && obj.event) auditCalls.push(obj);
  },
  warn: () => {},
  error: () => {},
  child: (bindings: any) => ({
    ...logger,
    info: (obj: any, msg?: string) => {
      const merged = { ...bindings, ...obj };
      if (merged.audit === true) auditCalls.push({ ...merged, msg });
    },
  }),
};

function makeConfig(cwd: string): BotConfigBase {
  return {
    name: 'test-bot',
    engine: 'claude',
    claude: {
      defaultWorkingDirectory: cwd,
      maxTurns: undefined,
      maxBudgetUsd: undefined,
      model: undefined,
      apiKey: undefined,
      outputsBaseDir: path.join(tmp, 'outputs'),
      downloadsDir: path.join(tmp, 'downloads'),
      backend: 'pty',
    },
    persistentExecutor: { enabled: true },
  } as BotConfigBase;
}

function makeSender() {
  return {
    async sendCard() {
      return 'msg-1';
    },
    async updateCard() {
      return true;
    },
    async sendQuestionCard() {
      return 'q-1';
    },
    async updateQuestionCard() {
      return true;
    },
    async sendTextNotice() {},
    async sendText() {
      return 'txt-1';
    },
  } as any;
}

function writeTranscript(cwd: string, ageMs: number, compacted: boolean) {
  const p = transcriptPathFor(cwd, SID);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '{"type":"user"}\n' + (compacted ? COMPACT_LINE : '') + '{"type":"user"}\n');
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(p, t, t);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rollover-bridge-'));
  savedHome = process.env.HOME;
  savedStore = process.env.SESSION_STORE_DIR;
  process.env.HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  process.env.SESSION_STORE_DIR = path.join(tmp, 'store');
  auditCalls.length = 0;
  _resetScanCache();
});

afterEach(() => {
  process.env.HOME = savedHome;
  if (savedStore === undefined) delete process.env.SESSION_STORE_DIR;
  else process.env.SESSION_STORE_DIR = savedStore;
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeBridge(cwd: string) {
  const bridge = new MessageBridge(makeConfig(cwd), logger, makeSender()) as any;
  bridge.releaseChatExecutor = vi.fn(async () => {});
  return bridge;
}

describe('maybeRolloverSession (shared orchestration)', () => {
  it('rolls over an idle+compacted session: clears sessionId, audits, renders handoff from registry', async () => {
    const cwd = path.join(tmp, 'proj');
    writeTranscript(cwd, 5 * H, true);
    const bridge = makeBridge(cwd);
    bridge.sessionManager.setSessionId('chat-a', SID, 'claude');
    bridge.sessionRegistry = {
      findByChatId: () => ({ id: 'reg-1' }),
      getMessages: () => [
        { role: 'user', text: '帮我出三张海报', timestamp: 1 },
        { role: 'assistant', text: '三张海报做好了', timestamp: 2 },
      ],
    };
    const session = bridge.sessionManager.getSession('chat-a');
    const r = await bridge.maybeRolloverSession('chat-a', session, 'claude', 'u1', 'api');
    expect(r.rolledOver).toBe(true);
    expect(r.handoffReminder).toContain('<system-reminder>');
    expect(r.handoffReminder).toContain('三张海报做好了');
    expect(bridge.sessionManager.getSession('chat-a').sessionId).toBeUndefined();
    expect(bridge.releaseChatExecutor).toHaveBeenCalledWith('chat-a', 'idle-compacted-rollover');
    const ev = auditCalls.find((c) => c.event === 'session_rollover');
    expect(ev).toBeTruthy();
    expect(ev.source).toBe('api'); // AuditLogger 把 meta 摊平到顶层
    expect(ev.previousSessionId).toBe(SID);
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  });

  it('leaves a never-compacted or recently-used session alone', async () => {
    const cwd = path.join(tmp, 'proj');
    const bridge = makeBridge(cwd);
    bridge.sessionManager.setSessionId('chat-b', SID, 'claude');
    const session = bridge.sessionManager.getSession('chat-b');

    writeTranscript(cwd, 5 * H, false); // idle but never compacted
    expect((await bridge.maybeRolloverSession('chat-b', session, 'claude', 'u1', 'message')).rolledOver).toBe(false);
    _resetScanCache();
    writeTranscript(cwd, 10 * 60_000, true); // compacted but used 10 min ago
    expect((await bridge.maybeRolloverSession('chat-b', session, 'claude', 'u1', 'message')).rolledOver).toBe(false);
    expect(bridge.sessionManager.getSession('chat-b').sessionId).toBe(SID);
    expect(auditCalls.find((c) => c.event === 'session_rollover')).toBeUndefined();
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  });

  it('never throws: a failing registry still rolls over without handoff', async () => {
    const cwd = path.join(tmp, 'proj');
    writeTranscript(cwd, 5 * H, true);
    const bridge = makeBridge(cwd);
    bridge.sessionManager.setSessionId('chat-c', SID, 'claude');
    bridge.sessionRegistry = {
      findByChatId: () => {
        throw new Error('db gone');
      },
    };
    const r = await bridge.maybeRolloverSession(
      'chat-c',
      bridge.sessionManager.getSession('chat-c'),
      'claude',
      undefined,
      'api',
    );
    expect(r.rolledOver).toBe(true);
    expect(r.handoffReminder).toBeUndefined();
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  });
});

describe('executeApiTask (scheduled daily report / API tasks) honours rollover', () => {
  it('passes freshSession=true and prepends the handoff block to the task prompt', async () => {
    const cwd = path.join(tmp, 'proj');
    writeTranscript(cwd, 5 * H, true);
    const bridge = makeBridge(cwd);
    bridge.sessionManager.setSessionId('chat-d', SID, 'claude');
    bridge.sessionRegistry = {
      findByChatId: () => ({ id: 'reg-1' }),
      getMessages: () => [{ role: 'assistant', text: '昨天的日报已发', timestamp: 2 }],
    };
    let captured: any;
    bridge.runOneTurn = vi.fn(async (_chatId: string, _engine: string, opts: any) => {
      captured = opts;
      throw new Error('stop-here');
    });
    // A turn that fails to start resolves as a failed task (card finalized), it does not throw.
    const res = await bridge.executeApiTask({ prompt: '请生成本群昨日日报', chatId: 'chat-d' });
    expect(res).toMatchObject({ success: false });
    expect(res.error).toContain('stop-here');
    expect(captured.freshSession).toBe(true);
    expect(captured.prompt.startsWith('<system-reminder>')).toBe(true);
    expect(captured.prompt).toContain('昨天的日报已发');
    expect(captured.prompt.trimEnd().endsWith('请生成本群昨日日报')).toBe(true);
    expect(bridge.sessionManager.getSession('chat-d').sessionId).toBeUndefined();
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  });

  it('skips rollover for constrained turns (maxTurns / allowedTools, e.g. voice)', async () => {
    const cwd = path.join(tmp, 'proj');
    writeTranscript(cwd, 5 * H, true);
    const bridge = makeBridge(cwd);
    bridge.sessionManager.setSessionId('chat-e', SID, 'claude');
    let captured: any;
    bridge.runOneTurn = vi.fn(async (_c: string, _e: string, opts: any) => {
      captured = opts;
      throw new Error('stop-here');
    });
    const res = await bridge.executeApiTask({ prompt: 'hi', chatId: 'chat-e', maxTurns: 1 });
    expect(res.error).toContain('stop-here');
    expect(captured.freshSession).toBe(false);
    expect(captured.prompt).toBe('hi');
    expect(bridge.sessionManager.getSession('chat-e').sessionId).toBe(SID);
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  });
});

describe('[design-note X] lead mode', () => {
  function writeUsageTranscript(cwd: string, contextTokens: number, ageMs = 60_000) {
    const p = transcriptPathFor(cwd, SID);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const usage = { input_tokens: 10, cache_read_input_tokens: contextTokens - 1010, cache_creation_input_tokens: 1000, output_tokens: 50 };
    fs.writeFileSync(p, '{"type":"user"}\n' + JSON.stringify({ type: 'assistant', message: { id: 'm1', usage } }) + '\n');
    const t = (Date.now() - ageMs) / 1000;
    fs.utimesSync(p, t, t);
  }

  function makeLeadBridge(cwd: string, leadTeam?: { team: string; rolloverAtTokens?: number }) {
    const config = { ...makeConfig(cwd), ...(leadTeam ? { leadTeam } : {}) } as BotConfigBase;
    const bridge = new MessageBridge(config, logger, makeSender()) as any;
    bridge.releaseChatExecutor = vi.fn(async () => {});
    bridge.setAgentTeamStore({
      listAgents: () => [
        { name: 'worker', engine: 'deepseek', role: 'executor', status: 'idle' },
        { name: 'checker', engine: 'deepseek', role: 'checker', status: 'idle' },
      ],
    });
    return bridge;
  }

  function destroy(bridge: any) {
    try {
      bridge.destroy();
    } catch {
      /* ignore */
    }
  }

  it('rolls a lead chat over once the last context passes the threshold, without idle/compaction', async () => {
    const cwd = path.join(tmp, 'proj');
    writeUsageTranscript(cwd, 90_000);
    const bridge = makeLeadBridge(cwd, { team: 'ds-v2' });
    bridge.sessionManager.setSessionId('chat-lead', SID, 'claude');
    bridge.sessionRegistry = {
      findByChatId: () => ({ id: 'reg-1' }),
      getMessages: () => [
        { role: 'user', text: '盘点环境变量', timestamp: 1 },
        { role: 'assistant', text: '盘点完成，43 个', timestamp: 2 },
      ],
    };
    const r = await bridge.maybeRolloverSession('chat-lead', bridge.sessionManager.getSession('chat-lead'), 'claude', 'u1', 'message');
    expect(r.rolledOver).toBe(true);
    expect(r.handoffReminder).toContain('上下文已达约 90k token');
    expect(r.handoffReminder).toContain('盘点完成，43 个');
    expect(bridge.releaseChatExecutor).toHaveBeenCalledWith('chat-lead', 'context-size-rollover');
    const ev = auditCalls.find((c) => c.event === 'session_rollover');
    expect(ev.reason).toBe('context-size');
    expect(ev.contextTokens).toBe(90_000);
    destroy(bridge);
  });

  it('keeps the session below the threshold, honours rolloverAtTokens, and 0 disables', async () => {
    const cwd = path.join(tmp, 'proj');
    writeUsageTranscript(cwd, 70_000);
    for (const [lead, expected] of [
      [{ team: 'ds-v2' }, false],
      [{ team: 'ds-v2', rolloverAtTokens: 60_000 }, true],
      [{ team: 'ds-v2', rolloverAtTokens: 0 }, false],
    ] as const) {
      _resetScanCache();
      const bridge = makeLeadBridge(cwd, lead);
      bridge.sessionManager.setSessionId('chat-lead', SID, 'claude');
      const r = await bridge.maybeRolloverSession('chat-lead', bridge.sessionManager.getSession('chat-lead'), 'claude', 'u1', 'message');
      expect(r.rolledOver).toBe(expected);
      destroy(bridge);
    }
  });

  it('rolls team member chats over at the member threshold (any bot), without a handoff block', async () => {
    const cwd = path.join(tmp, 'proj');
    writeUsageTranscript(cwd, 65_000);
    const host = makeLeadBridge(cwd); // execution host: no leadTeam of its own
    host.sessionRegistry = {
      findByChatId: () => ({ id: 'reg-1' }),
      getMessages: () => [{ role: 'user', text: 'old member brief', timestamp: 1 }],
    };
    host.sessionManager.setSessionId('team:ds-v2:worker', SID, 'deepseek');
    const r1 = await host.maybeRolloverSession('team:ds-v2:worker', host.sessionManager.getSession('team:ds-v2:worker'), 'deepseek', 'agent-team-supervisor', 'api');
    expect(r1.rolledOver).toBe(true);
    expect(r1.handoffReminder).toBeUndefined();
    expect(host.releaseChatExecutor).toHaveBeenCalledWith('team:ds-v2:worker', 'context-size-rollover');
    destroy(host);

    _resetScanCache();
    writeUsageTranscript(cwd, 50_000);
    const below = makeLeadBridge(cwd);
    below.sessionManager.setSessionId('team:ds-v2:worker', SID, 'deepseek');
    const r2 = await below.maybeRolloverSession('team:ds-v2:worker', below.sessionManager.getSession('team:ds-v2:worker'), 'deepseek', 'agent-team-supervisor', 'api');
    expect(r2.rolledOver).toBe(false);
    destroy(below);
  });

  it('honours LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS=0 and never size-rolls plain user chats', async () => {
    const cwd = path.join(tmp, 'proj');
    writeUsageTranscript(cwd, 150_000);
    vi.stubEnv('LUCKAGENT_TEAM_MEMBER_ROLLOVER_TOKENS', '0');
    const host = makeLeadBridge(cwd);
    host.sessionManager.setSessionId('team:ds-v2:worker', SID, 'deepseek');
    const r1 = await host.maybeRolloverSession('team:ds-v2:worker', host.sessionManager.getSession('team:ds-v2:worker'), 'deepseek', 'agent-team-supervisor', 'api');
    expect(r1.rolledOver).toBe(false);
    vi.unstubAllEnvs();
    destroy(host);

    const plain = makeLeadBridge(cwd);
    plain.sessionManager.setSessionId('chat-x', SID, 'claude');
    const r2 = await plain.maybeRolloverSession('chat-x', plain.sessionManager.getSession('chat-x'), 'claude', 'u1', 'message');
    expect(r2.rolledOver).toBe(false);
    destroy(plain);
  });

  it('injects the lead-mode prompt for user-facing chats only', async () => {
    const cwd = path.join(tmp, 'proj');
    const bridge = makeLeadBridge(cwd, { team: 'ds-v2' });
    const seen: Record<string, any> = {};
    bridge.runOneTurn = vi.fn(async (chatId: string, _e: string, opts: any) => {
      seen[chatId] = opts.apiContext;
      throw new Error('stop-here');
    });
    await bridge.executeApiTask({ prompt: 'hi', chatId: 'oc_user_chat' });
    await bridge.executeApiTask({ prompt: 'hi', chatId: 'team:ds-v2:worker' });
    expect(seen['oc_user_chat'].leadModePrompt).toContain('团队 `ds-v2` 的指挥');
    expect(seen['oc_user_chat'].leadModePrompt).toContain('- checker（deepseek，checker）');
    expect(seen['team:ds-v2:worker'].leadModePrompt).toBeUndefined();
    destroy(bridge);

    const plain = makeLeadBridge(cwd);
    plain.runOneTurn = vi.fn(async (chatId: string, _e: string, opts: any) => {
      seen['plain'] = opts.apiContext;
      throw new Error('stop-here');
    });
    await plain.executeApiTask({ prompt: 'hi', chatId: 'oc_user_chat' });
    expect(seen['plain'].leadModePrompt).toBeUndefined();
    destroy(plain);
  });
});

describe('[design-note X] lead progress on the card', () => {
  const teamSnapshot = (running: boolean) => ({
    team: { name: 'ds-v2', status: 'active', chatIds: [], displayChatIds: [] },
    agents: [{ name: 'worker', status: running ? 'working' : 'idle' }],
    tasks: running ? [{ id: 7, subject: '建文档', status: 'in_progress', owner: 'worker' }] : [],
    runs: running ? [{ id: 'run-1', agentName: 'worker', taskId: 7, status: 'running', output: '第 3 步 · Bash lark-cli docs +create', updatedAt: 1 }] : [],
  });

  function makeStore(running: { value: boolean }) {
    return {
      listAgents: () => [{ name: 'worker', engine: 'deepseek', status: 'idle' }],
      findTeamForChat: () => undefined,
      getTeam: (name: string) => (name === 'ds-v2' ? { name, status: 'active' } : undefined),
      status: () => teamSnapshot(running.value),
    };
  }

  function makeBridge(cwd: string, leadTeam?: { team: string }, sender = makeSender()) {
    const config = { ...makeConfig(cwd), ...(leadTeam ? { leadTeam } : {}) } as BotConfigBase;
    const bridge = new MessageBridge(config, logger, sender) as any;
    bridge.releaseChatExecutor = vi.fn(async () => {});
    return bridge;
  }

  it('shows the lead team on a lead bot\'s user chat only while work is in flight', () => {
    const cwd = path.join(tmp, 'proj');
    const running = { value: true };
    const lead = makeBridge(cwd, { team: 'ds-v2' });
    lead.setAgentTeamStore(makeStore(running));
    const base = { status: 'running', userPrompt: 'x', responseText: '', toolCalls: [] };

    const busy = lead.enrichWithAgentTeams(base, 'oc_user');
    expect(busy.teamState.name).toBe('ds-v2');
    expect(busy.teamState.tasks[0].subject).toBe('建文档');
    expect(busy.backgroundEvents[0].lastEvent).toBe('第 3 步 · Bash lark-cli docs +create');

    running.value = false;
    expect(lead.enrichWithAgentTeams(base, 'oc_user').teamState).toBeUndefined();
    running.value = true;
    expect(lead.enrichWithAgentTeams(base, 'team:ds-v2:worker').teamState).toBeUndefined();

    const plain = makeBridge(cwd);
    plain.setAgentTeamStore(makeStore(running));
    expect(plain.enrichWithAgentTeams(base, 'oc_user').teamState).toBeUndefined();
    for (const b of [lead, plain]) try { b.destroy(); } catch { /* ignore */ }
  });

  it('re-renders the running card while the lead blocks in one long tool call', async () => {
    vi.stubEnv('LUCKAGENT_LEAD_PROGRESS_REFRESH_MS', '40');
    const cwd = path.join(tmp, 'proj');
    fs.mkdirSync(cwd, { recursive: true });
    const updates: any[] = [];
    const sender = { ...makeSender(), async updateCard(_id: string, state: any) { updates.push(state); return true; } };

    const run = async (leadTeam?: { team: string }) => {
      updates.length = 0;
      const bridge = makeBridge(cwd, leadTeam, sender);
      bridge.setAgentTeamStore(makeStore({ value: true }));
      bridge.runOneTurn = vi.fn(async () => ({
        stream: (async function* () {
          await new Promise((r) => setTimeout(r, 2_000)); // the blocking `teams wait`
          yield { type: 'result', subtype: 'success', result: 'done', session_id: SID, is_error: false };
        })(),
        finish: () => {},
      }));
      await bridge.executeQuery({ userId: 'u1', chatId: 'oc_user', text: 'go', messageId: 'm1', chatType: 'group' });
      const teamUpdates = updates.filter((u) => u.teamState?.name === 'ds-v2' && u.status !== 'complete');
      try { bridge.destroy(); } catch { /* ignore */ }
      return teamUpdates.length;
    };

    expect(await run({ team: 'ds-v2' })).toBeGreaterThanOrEqual(1);
    expect(await run()).toBe(0);
    vi.unstubAllEnvs();
  }, 15_000);
});
