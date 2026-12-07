import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../src/api/bot-registry.js';
import { AgentTeamStore } from '../src/agent-teams/team-store.js';
import { AgentTeamSupervisor, describeRunForActivity, formatMemberStep } from '../src/agent-teams/team-supervisor.js';
import { claudeProjectsDir } from '../src/engines/claude/session-lister.js';

const logger = {
  child: () => logger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as any;

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'luckagent-agent-team-supervisor-'));
  return new AgentTeamStore(logger, join(dir, 'teams.db'));
}

function makeRegistry(executeApiTask: any, stopChatTask = vi.fn(), sendAgentActivityCard = vi.fn(), leadTeam = 'demo') {
  const setSessionEngine = vi.fn();
  const setSessionId = vi.fn();
  const releaseChatExecutor = vi.fn(async () => {});
  const bridge = {
    getSessionManager: () => ({ setSessionEngine, setSessionId }),
    executeApiTask,
    stopChatTask,
    sendAgentActivityCard,
    releaseChatExecutor,
  };
  const registry = new BotRegistry();
  registry.register({
    name: 'luckagent',
    platform: 'feishu',
    bridge,
    sender: {},
    config: {
      name: 'luckagent',
      engine: 'deepseek',
      leadTeam: { team: leadTeam },
      claude: { defaultWorkingDirectory: process.cwd() },
    },
  } as any);
  return { registry, bridge, setSessionEngine, setSessionId, stopChatTask, sendAgentActivityCard, releaseChatExecutor };
}

async function waitFor(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 2_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError;
}

describe('AgentTeamSupervisor', () => {
  it('recovers stale running runs left by a previous bridge process', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    const task = store.createTask('demo', { subject: 'Interrupted task', owner: 'worker', blockedBy: [99] });
    store.updateTask('demo', task.id, { status: 'in_progress' });
    const run = store.createRun('demo', { agentName: 'worker', taskId: task.id });
    store.setAgentStatus('demo', 'worker', 'working');

    const { registry } = makeRegistry(vi.fn());
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });
    supervisor.start();

    await waitFor(() => {
      expect(store.getRun('demo', run.id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('Bridge restarted'),
      });
    });
    expect(store.getTask('demo', task.id)).toMatchObject({
      status: 'pending',
      result: expect.stringContaining(run.id),
    });
    expect(store.getAgent('demo', 'worker')).toMatchObject({ status: 'idle' });
    expect(store.listMessages('demo', 'lead', false)[0]).toMatchObject({
      fromName: 'worker',
      summary: expect.stringContaining('Recovered stale run'),
    });
    supervisor.destroy();
    store.close();
  });

  it('runs a member in an independent team chat session and reports to lead', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek', role: 'Worker' });
    store.createTask('demo', { subject: 'Inspect supervisor', owner: 'worker' });
    store.sendMessage('demo', { fromName: 'lead', toName: 'worker', body: 'Please inspect task 1' });

    const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => ({
      success: true,
      responseText: `done from ${chatId}`,
      sessionId: `session-${chatId}`,
    }));
    const { registry, setSessionEngine, releaseChatExecutor } = makeRegistry(executeApiTask);

    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });
    await supervisor.tick();

    await waitFor(() => {
      expect(executeApiTask).toHaveBeenCalledWith(expect.objectContaining({
        chatId: 'team:demo:worker',
        userId: 'agent-team-supervisor',
        sendCards: false,
      }));
    });
    expect(setSessionEngine).toHaveBeenCalledWith('team:demo:worker', 'deepseek');
    expect(releaseChatExecutor).not.toHaveBeenCalled(); // shared (non-isolated) session is kept
    expect(store.listTasks('demo')[0]).toMatchObject({ status: 'completed', result: 'done from team:demo:worker' });
    expect(store.getAgent('demo', 'worker')).toMatchObject({ sessionId: 'session-team:demo:worker' });
    expect(store.listMessages('demo', 'worker', true)).toHaveLength(0);

    await waitFor(() => {
      expect(store.listMessages('demo', 'lead', true)).toHaveLength(1);
    });

    await supervisor.tick();
    expect(executeApiTask).not.toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'team:demo:lead',
    }));

    const runs = store.listRuns('demo');
    expect(runs.some((run) => run.agentName === 'worker' && run.status === 'completed')).toBe(true);
    expect(runs.some((run) => run.agentName === 'lead')).toBe(false);
    supervisor.destroy();
    store.close();
  });

  it('releases the executor of each isolated (parallel) run when it ends, but keeps the shared session\'s', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek', role: 'Worker' });
    store.createTask('demo', { subject: 'Task A', owner: 'worker' });
    store.createTask('demo', { subject: 'Task B', owner: 'worker' });
    const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => ({ success: true, responseText: `done ${chatId}` }));
    const { registry, releaseChatExecutor } = makeRegistry(executeApiTask);

    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });
    await supervisor.tick();
    await waitFor(() => {
      expect(store.listTasks('demo').every((t) => t.status === 'completed')).toBe(true);
      expect(releaseChatExecutor).toHaveBeenCalledTimes(2);
    });
    const released = releaseChatExecutor.mock.calls.map((c: any[]) => c[0] as string);
    expect(released.every((id) => /^team:demo:worker:.+/.test(id))).toBe(true);
    expect(new Set(released).size).toBe(2);
    expect(released).not.toContain('team:demo:worker');
    supervisor.destroy();
  });

  it('sends an agent activity card to display chats when a member finishes', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Notify task', owner: 'worker' });

    const executeApiTask = vi.fn(async () => ({
      success: true,
      responseText: 'member report',
      sessionId: 'sid',
    }));
    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(executeApiTask, vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(sendAgentActivityCard).toHaveBeenCalledWith(
        'oc_main',
        expect.stringContaining('demo / worker'),
      );
    });
    expect(sendAgentActivityCard.mock.calls[0][1]).toContain('member report');
    expect(sendAgentActivityCard.mock.calls[0][1]).not.toContain('Completed run');
    supervisor.destroy();
    store.close();
  });

  it('runs members and sends activity cards on the bot that leads the team, not another bot', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Notify task', owner: 'worker' });

    const hostExecute = vi.fn(async () => ({ success: true, responseText: 'wrong host', sessionId: 'sid' }));
    const hostCard = vi.fn();
    const { registry } = makeRegistry(hostExecute, vi.fn(), hostCard, 'other-team');
    const leadExecute = vi.fn(async () => ({ success: true, responseText: 'member report', sessionId: 'sid' }));
    const leadCard = vi.fn();
    registry.register({
      name: 'LeadBot',
      platform: 'feishu',
      bridge: {
        getSessionManager: () => ({ setSessionEngine: vi.fn(), setSessionId: vi.fn() }),
        executeApiTask: leadExecute,
        sendAgentActivityCard: leadCard,
      },
      sender: {},
      config: { name: 'LeadBot', engine: 'claude', leadTeam: { team: 'demo' }, claude: { defaultWorkingDirectory: process.cwd() } },
    } as any);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(leadCard).toHaveBeenCalledWith('oc_main', expect.stringContaining('demo / worker'));
    });
    expect(leadExecute).toHaveBeenCalledTimes(1);
    expect(hostExecute).not.toHaveBeenCalled();
    expect(hostCard).not.toHaveBeenCalled();
    supervisor.destroy();
    store.close();
  });

  it('pauses a team with no running lead bot instead of borrowing another bot, and resumes when it is back', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Waits', owner: 'worker' });

    const executeApiTask = vi.fn(async () => ({ success: true, responseText: 'ok', sessionId: 'sid' }));
    const { registry } = makeRegistry(executeApiTask, vi.fn(), vi.fn(), 'other-team');
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(executeApiTask).not.toHaveBeenCalled();
    expect(store.listTasks('demo')[0]).toMatchObject({ status: 'pending' });

    (registry.get('luckagent') as any).config.leadTeam = { team: 'demo' };
    await supervisor.tick();
    await waitFor(() => expect(executeApiTask).toHaveBeenCalledTimes(1));
    supervisor.destroy();
    store.close();
  });

  it('resumes a member session only when its transcript is in the host bot\'s workdir', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'luckagent-team-workdir-'));
    const home = mkdtempSync(join(tmpdir(), 'luckagent-team-home-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const projectDir = claudeProjectsDir(workdir, home);
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(join(projectDir, 'here.jsonl'), '');

      const store = makeStore();
      store.createTeam('demo', 'Demo');
      store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
      store.createAgent('demo', { name: 'checker', engine: 'deepseek' });
      store.setAgentSessionId('demo', 'worker', 'here', 'deepseek');
      store.setAgentSessionId('demo', 'checker', 'elsewhere', 'deepseek');
      store.createTask('demo', { subject: 'A', owner: 'worker' });
      store.createTask('demo', { subject: 'B', owner: 'checker' });

      const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => ({ success: true, responseText: 'ok', sessionId: `new-${chatId}` }));
      const { registry, setSessionId } = makeRegistry(executeApiTask);
      (registry.get('luckagent') as any).config.claude.defaultWorkingDirectory = workdir;
      const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

      await supervisor.tick();
      await waitFor(() => expect(executeApiTask).toHaveBeenCalledTimes(2));
      expect(setSessionId).toHaveBeenCalledWith('team:demo:worker', 'here', 'deepseek');
      expect(setSessionId).not.toHaveBeenCalledWith('team:demo:checker', 'elsewhere', 'deepseek');
      supervisor.destroy();
      store.close();
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it('records the member\'s latest step as live run output, replaced by the final reply', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Step task', owner: 'worker' });

    let seenDuringRun: string | undefined;
    const executeApiTask = vi.fn(async (opts: any) => {
      opts.onUpdate({ responseText: '', toolCalls: [{ name: 'Bash', detail: 'ls', status: 'done' }, { name: 'Write', detail: 'flow.mmd', status: 'running' }] });
      seenDuringRun = store.listRuns('demo')[0]?.output;
      return { success: true, responseText: 'final report', sessionId: 'sid' };
    });
    const { registry } = makeRegistry(executeApiTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => expect(store.listRuns('demo')[0]?.status).toBe('completed'));
    expect(seenDuringRun).toBe('第 2 步 · Write flow.mmd');
    expect(store.listRuns('demo')[0]?.output).toBe('final report');
    supervisor.destroy();
    store.close();
  });

  it('formats the latest member step compactly', () => {
    expect(formatMemberStep(undefined)).toBeUndefined();
    expect(formatMemberStep([])).toBeUndefined();
    expect(formatMemberStep([{ name: 'Read', detail: '', status: 'done' }])).toBe('第 1 步 · Read');
    const long = formatMemberStep([{ name: 'Bash', detail: `a\n${'x'.repeat(200)}`, status: 'running' }])!;
    expect(long.startsWith('第 1 步 · Bash a x')).toBe(true);
    expect(long.endsWith('…')).toBe(true);
    expect(long.length).toBeLessThan(110);
  });

  it('emits one idle digest when a busy team drains all open work', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Digest task', owner: 'worker' });

    const executeApiTask = vi.fn(async () => ({
      success: true,
      responseText: 'done',
      sessionId: 'sid',
    }));
    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(executeApiTask, vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listMessages('demo', 'lead', true)).toHaveLength(1);
    });
    expect(sendAgentActivityCard.mock.calls.some((call) => call[1].includes('demo / idle digest'))).toBe(false);

    await supervisor.tick();
    await waitFor(() => {
      expect(sendAgentActivityCard.mock.calls.some((call) => call[1].includes('demo / idle digest'))).toBe(true);
    });

    const digestCalls = sendAgentActivityCard.mock.calls.filter((call) => call[1].includes('demo / idle digest'));
    expect(digestCalls).toHaveLength(1);
    expect(digestCalls[0][0]).toBe('oc_main');
    expect(digestCalls[0][1]).toContain('Team is idle.');
    expect(digestCalls[0][1]).toContain('Open tasks: 0');
    expect(digestCalls[0][1]).toContain('Running runs: 0');

    await supervisor.tick();
    const digestCallsAfterSecondTick = sendAgentActivityCard.mock.calls.filter((call) => call[1].includes('demo / idle digest'));
    expect(digestCallsAfterSecondTick).toHaveLength(1);
    supervisor.destroy();
    store.close();
  });

  it('does not emit an idle digest while open work remains', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Blocked task', owner: 'worker', blockedBy: [1] });

    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(vi.fn(), vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    expect(sendAgentActivityCard.mock.calls.some((call) => call[1].includes('idle digest'))).toBe(false);
    supervisor.destroy();
    store.close();
  });

  it('sends lead inbox messages as activity when the team has no lead agent member', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.sendMessage('demo', {
      fromName: 'worker',
      toName: 'lead',
      summary: 'member finished',
      body: 'Worker final report',
    });

    const executeApiTask = vi.fn(async () => ({
      success: true,
      responseText: '长沙当前多云，约 28°C。',
      sessionId: 'sid',
    }));
    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(executeApiTask, vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    expect(executeApiTask).not.toHaveBeenCalled();
    expect(sendAgentActivityCard).toHaveBeenCalledWith(
      'oc_main',
      expect.stringContaining('demo / lead'),
    );
    expect(sendAgentActivityCard.mock.calls[0][1]).toContain('Worker final report');
    expect(store.listMessages('demo', 'lead', true)).toHaveLength(0);
    expect(store.listRuns('demo').some((run) => run.agentName === 'lead')).toBe(false);
    supervisor.destroy();
    store.close();
  });

  it('runs lead as a normal nested member when the team defines one', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'lead', engine: 'deepseek' });
    store.sendMessage('demo', {
      fromName: 'worker',
      toName: 'lead',
      summary: 'member finished',
      body: 'Worker final report',
    });

    const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => ({
      success: true,
      responseText: `lead reply from ${chatId}`,
      sessionId: 'lead-sid',
    }));
    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(executeApiTask, vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(executeApiTask).toHaveBeenCalledWith(expect.objectContaining({
        chatId: 'team:demo:lead',
      }));
    });
    expect(sendAgentActivityCard).toHaveBeenCalledWith(
      'oc_main',
      expect.stringContaining('demo / lead'),
    );
    expect(sendAgentActivityCard.mock.calls[0][1]).toContain('lead reply from team:demo:lead');
    expect(store.listRuns('demo').some((run) => run.agentName === 'lead' && run.status === 'completed')).toBe(true);
    supervisor.destroy();
    store.close();
  });

  it('uses the member lead message as the agent activity body when one was sent during the run', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo', { displayChatIds: ['oc_main'] });
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Weather', owner: 'worker' });

    const executeApiTask = vi.fn(async () => {
      store.sendMessage('demo', {
        fromName: 'worker',
        toName: 'lead',
        summary: 'weather report',
        body: '北京当前多云，约 26°C。',
      });
      return {
        success: true,
        responseText: 'No files edited. Completed task and sent message #1.',
        sessionId: 'sid',
      };
    });
    const sendAgentActivityCard = vi.fn();
    const { registry } = makeRegistry(executeApiTask, vi.fn(), sendAgentActivityCard);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(sendAgentActivityCard).toHaveBeenCalledWith(
        'oc_main',
        expect.stringContaining('demo / lead'),
      );
    });
    expect(sendAgentActivityCard.mock.calls[0][1]).toContain('北京当前多云，约 26°C。');
    expect(sendAgentActivityCard.mock.calls[0][1]).not.toContain('No files edited');
    expect(store.listMessages('demo', 'lead').filter((message) => message.fromName === 'worker')).toHaveLength(1);
    expect(store.listMessages('demo', 'lead', true)).toHaveLength(0);
    supervisor.destroy();
    store.close();
  });

  it('persists heartbeat output while a member run is still running', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Long task', owner: 'worker' });

    let resolveRun!: () => void;
    const executeApiTask = vi.fn(async ({ onUpdate }: any) => {
      onUpdate?.({ status: 'running', userPrompt: 'p', responseText: 'hello', toolCalls: [] }, 'msg', false);
      onUpdate?.({ status: 'running', userPrompt: 'p', responseText: 'hello world', toolCalls: [] }, 'msg', false);
      await new Promise<void>((resolve) => { resolveRun = resolve; });
      return { success: true, responseText: 'final output', sessionId: 'sid' };
    });
    const { registry } = makeRegistry(executeApiTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listRuns('demo')[0]).toMatchObject({ status: 'running', output: 'hello world' });
    });

    resolveRun();
    await waitFor(() => {
      expect(store.listRuns('demo')[0]).toMatchObject({ status: 'completed', output: 'final output' });
    });
    supervisor.destroy();
    store.close();
  });

  it('runs multiple pending tasks for the same member concurrently in isolated sessions', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'reviewer', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Verify API routes', owner: 'reviewer' });
    store.createTask('demo', { subject: 'Verify web UI', owner: 'reviewer' });

    const pending: Array<{
      chatId: string;
      resolve: (value: { success: boolean; responseText: string; sessionId: string }) => void;
    }> = [];
    const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => {
      return await new Promise<{ success: boolean; responseText: string; sessionId: string }>((resolve) => {
        pending.push({
          chatId,
          resolve,
        });
      });
    });
    const { registry, setSessionId } = makeRegistry(executeApiTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(executeApiTask).toHaveBeenCalledTimes(2);
    });

    const chatIds = pending.map((run) => run.chatId);
    expect(new Set(chatIds).size).toBe(2);
    expect(chatIds.every((chatId) => chatId.startsWith('team:demo:reviewer:run-'))).toBe(true);
    expect(setSessionId).not.toHaveBeenCalled();
    expect(store.listRuns('demo').filter((run) => run.agentName === 'reviewer' && run.status === 'running')).toHaveLength(2);
    expect(store.listTasks('demo').filter((task) => task.status === 'in_progress')).toHaveLength(2);
    expect(store.getAgent('demo', 'reviewer')).toMatchObject({ status: 'working' });

    pending[0]!.resolve({ success: true, responseText: 'api verified', sessionId: 'isolated-api' });
    await waitFor(() => {
      expect(store.listRuns('demo').filter((run) => run.status === 'completed')).toHaveLength(1);
    });
    expect(store.getAgent('demo', 'reviewer')).toMatchObject({ status: 'working' });

    pending[1]!.resolve({ success: true, responseText: 'ui verified', sessionId: 'isolated-ui' });
    await waitFor(() => {
      expect(store.listRuns('demo').filter((run) => run.status === 'completed')).toHaveLength(2);
      expect(store.listTasks('demo').filter((task) => task.status === 'completed')).toHaveLength(2);
      expect(store.getAgent('demo', 'reviewer')).toMatchObject({ status: 'idle' });
    });
    expect(store.getAgent('demo', 'reviewer')?.sessionId).toBeUndefined();
    supervisor.destroy();
    store.close();
  });

  it('pairs dispatch wake-up messages with their tasks instead of starting extra message lanes', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'reviewer', engine: 'deepseek' });
    const apiTask = store.createTask('demo', { subject: 'Verify API routes', owner: 'reviewer' });
    const uiTask = store.createTask('demo', { subject: 'Verify web UI', owner: 'reviewer' });
    store.sendMessage('demo', {
      fromName: 'lead',
      toName: 'reviewer',
      summary: `Task #${apiTask.id}: Verify API routes`,
      body: `Start task #${apiTask.id}: Verify API routes`,
    });
    store.sendMessage('demo', {
      fromName: 'lead',
      toName: 'reviewer',
      summary: `Task #${uiTask.id}: Verify web UI`,
      body: `Start task #${uiTask.id}: Verify web UI`,
    });

    const pending: Array<{
      chatId: string;
      prompt: string;
      resolve: (value: { success: boolean; responseText: string; sessionId: string }) => void;
    }> = [];
    const executeApiTask = vi.fn(async ({ chatId, prompt }: { chatId: string; prompt: string }) => {
      return await new Promise<{ success: boolean; responseText: string; sessionId: string }>((resolve) => {
        pending.push({ chatId, prompt, resolve });
      });
    });
    const { registry } = makeRegistry(executeApiTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(executeApiTask).toHaveBeenCalledTimes(2);
    });

    expect(store.listMessages('demo', 'reviewer', true)).toHaveLength(0);
    expect(pending.map((run) => run.prompt).join('\n')).toContain(`#${apiTask.id}`);
    expect(pending.map((run) => run.prompt).join('\n')).toContain(`#${uiTask.id}`);
    // [design-note X] every member prompt carries the evidence rules
    for (const run of pending) expect(run.prompt).toContain('"Evidence" section');

    for (const run of pending) {
      run.resolve({ success: true, responseText: 'verified', sessionId: run.chatId });
    }
    await waitFor(() => {
      expect(store.listRuns('demo').filter((run) => run.status === 'completed')).toHaveLength(2);
      expect(store.listTasks('demo').filter((task) => task.status === 'completed')).toHaveLength(2);
    });
    supervisor.destroy();
    store.close();
  });

  it('stops one same-agent parallel run without stopping its sibling lane', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'reviewer', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Verify API routes', owner: 'reviewer' });
    store.createTask('demo', { subject: 'Verify web UI', owner: 'reviewer' });

    const pending: Array<{
      chatId: string;
      resolve: (value: { success: boolean; responseText: string; sessionId: string }) => void;
    }> = [];
    const executeApiTask = vi.fn(async ({ chatId }: { chatId: string }) => {
      return await new Promise<{ success: boolean; responseText: string; sessionId: string }>((resolve) => {
        pending.push({ chatId, resolve });
      });
    });
    const stopChatTask = vi.fn();
    const { registry } = makeRegistry(executeApiTask, stopChatTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listRuns('demo').filter((run) => run.status === 'running')).toHaveLength(2);
    });
    const runs = store.listRuns('demo').filter((run) => run.status === 'running');
    const stoppedRun = runs[0]!;
    const siblingRun = runs[1]!;
    const stoppedChatId = pending.find((run) => run.chatId.endsWith(stoppedRun.id))?.chatId;
    expect(stoppedChatId).toBeTruthy();

    supervisor.stopRun('demo', stoppedRun.id);
    expect(stopChatTask).toHaveBeenCalledTimes(1);
    expect(stopChatTask).toHaveBeenCalledWith(stoppedChatId);
    expect(store.getRun('demo', stoppedRun.id)).toMatchObject({ status: 'stopped' });
    expect(store.getRun('demo', siblingRun.id)).toMatchObject({ status: 'running' });
    expect(store.getTask('demo', stoppedRun.taskId!)).toMatchObject({ status: 'pending' });
    expect(store.getTask('demo', siblingRun.taskId!)).toMatchObject({ status: 'in_progress' });
    expect(store.getAgent('demo', 'reviewer')).toMatchObject({ status: 'working' });

    pending.find((run) => run.chatId.endsWith(siblingRun.id))?.resolve({
      success: true,
      responseText: 'sibling finished',
      sessionId: 'sibling-session',
    });
    await waitFor(() => {
      expect(store.getRun('demo', siblingRun.id)).toMatchObject({ status: 'completed' });
      expect(store.getAgent('demo', 'reviewer')).toMatchObject({ status: 'idle' });
    });
    supervisor.destroy();
    store.close();
  });

  it('requeues assigned tasks when a member run fails or crashes', async () => {
    const failedStore = makeStore();
    failedStore.createTeam('demo', 'Demo');
    failedStore.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    failedStore.createTask('demo', { subject: 'Fail task', owner: 'worker' });
    const failed = makeRegistry(vi.fn(async () => ({ success: false, responseText: 'bad output', error: 'boom' })));
    const failedSupervisor = new AgentTeamSupervisor({ registry: failed.registry, store: failedStore, logger, intervalMs: 60_000 });
    await failedSupervisor.tick();
    await waitFor(() => {
      expect(failedStore.listRuns('demo')[0]).toMatchObject({ status: 'failed', error: 'boom' });
      expect(failedStore.getTask('demo', 1)).toMatchObject({ status: 'pending', result: expect.stringContaining('boom') });
    });
    failedSupervisor.destroy();
    failedStore.close();

    const crashedStore = makeStore();
    crashedStore.createTeam('demo', 'Demo');
    crashedStore.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    crashedStore.createTask('demo', { subject: 'Crash task', owner: 'worker' });
    const crashed = makeRegistry(vi.fn(async () => { throw new Error('crash'); }));
    const crashedSupervisor = new AgentTeamSupervisor({ registry: crashed.registry, store: crashedStore, logger, intervalMs: 60_000 });
    await crashedSupervisor.tick();
    await waitFor(() => {
      expect(crashedStore.listRuns('demo')[0]).toMatchObject({ status: 'failed', error: 'crash' });
      expect(crashedStore.getTask('demo', 1)).toMatchObject({ status: 'pending', result: expect.stringContaining('crash') });
    });
    crashedSupervisor.destroy();
    crashedStore.close();
  });

  it('stops in-flight runs and suppresses late executor results', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Stop task', owner: 'worker' });

    let resolveRun!: () => void;
    const executeApiTask = vi.fn(async () => {
      await new Promise<void>((resolve) => { resolveRun = resolve; });
      return { success: true, responseText: 'late success', sessionId: 'sid' };
    });
    const stopChatTask = vi.fn();
    const { registry } = makeRegistry(executeApiTask, stopChatTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listRuns('demo')[0]).toMatchObject({ status: 'running' });
    });
    const run = store.listRuns('demo')[0];
    supervisor.stopRun('demo', run.id);
    expect(stopChatTask).toHaveBeenCalledWith('team:demo:worker');
    expect(store.getRun('demo', run.id)).toMatchObject({ status: 'stopped' });
    expect(store.getTask('demo', 1)).toMatchObject({ status: 'pending', result: expect.stringContaining('Stopped run') });

    resolveRun();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getRun('demo', run.id)).toMatchObject({ status: 'stopped' });
    expect(store.getRun('demo', run.id)?.output).not.toBe('late success');
    supervisor.destroy();
    store.close();
  });

  it('suppresses crash notice when an intentionally stopped run rejects', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Stop reject task', owner: 'worker' });

    let rejectRun!: (err: Error) => void;
    const executeApiTask = vi.fn(async () => {
      await new Promise<void>((_resolve, reject) => { rejectRun = reject; });
      return { success: true, responseText: 'unreachable', sessionId: 'sid' };
    });
    const stopChatTask = vi.fn();
    const { registry } = makeRegistry(executeApiTask, stopChatTask);
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listRuns('demo')[0]).toMatchObject({ status: 'running' });
    });
    const run = store.listRuns('demo')[0];
    supervisor.stopRun('demo', run.id);
    rejectRun(new Error('Task was stopped'));

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getRun('demo', run.id)).toMatchObject({ status: 'stopped' });
    expect(store.listMessages('demo', 'lead', true)).toHaveLength(0);
    expect(store.getTask('demo', 1)).toMatchObject({ status: 'pending', result: expect.stringContaining('Stopped run') });
    supervisor.destroy();
    store.close();
  });

  it('does not report a crash to lead when a stopped run aborts with an error', async () => {
    const store = makeStore();
    store.createTeam('demo', 'Demo');
    store.createAgent('demo', { name: 'worker', engine: 'deepseek' });
    store.createTask('demo', { subject: 'Abort task', owner: 'worker' });

    let rejectRun!: (err: Error) => void;
    const executeApiTask = vi.fn(async () => {
      await new Promise<void>((_resolve, reject) => { rejectRun = reject; });
      return { success: true, responseText: 'unreachable', sessionId: 'sid' };
    });
    const { registry } = makeRegistry(executeApiTask, vi.fn());
    const supervisor = new AgentTeamSupervisor({ registry, store, logger, intervalMs: 60_000 });

    await supervisor.tick();
    await waitFor(() => {
      expect(store.listRuns('demo')[0]).toMatchObject({ status: 'running' });
    });
    const run = store.listRuns('demo')[0];
    supervisor.stopRun('demo', run.id);
    rejectRun(new Error('aborted by stop'));

    await waitFor(() => {
      expect(store.getAgent('demo', 'worker')).toMatchObject({ status: 'idle' });
    });
    expect(store.getRun('demo', run.id)).toMatchObject({ status: 'stopped' });
    expect(store.getTask('demo', 1)).toMatchObject({ status: 'pending', result: expect.stringContaining('Stopped run') });
    expect(store.listMessages('demo', 'lead', true)).toHaveLength(0);
    supervisor.destroy();
    store.close();
  });
});

describe('describeRunForActivity', () => {
  it('names the task, else the first message', () => {
    expect(describeRunForActivity([], [{ id: 3, subject: '写分镜' } as any])).toBe('#3 写分镜');
    expect(describeRunForActivity([{ fromName: 'lead', summary: '自查一下', body: 'long' } as any], [])).toBe('lead 的消息：自查一下');
    expect(describeRunForActivity([], [])).toBe('团队协作任务');
  });
});
