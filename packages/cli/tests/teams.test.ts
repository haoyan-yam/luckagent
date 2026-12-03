import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIG_ENV = { ...process.env };

beforeEach(() => {
  process.env.API_PORT = '9100';
  process.env.API_SECRET = 'test-secret';
  delete process.env.LUCKAGENT_URL;
  delete process.env.LUCKAGENT_TEAM_AGENT;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...ORIG_ENV };
});

async function importFresh(): Promise<typeof import('../src/teams.js')> {
  vi.resetModules();
  return await import('../src/teams.js');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function calls(fetchMock: typeof fetch): [string, RequestInit][] {
  return (fetchMock as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls;
}

describe('luckagent teams CLI ergonomics', () => {
  it('agents spawn defaults new teammates to Claude', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ name: 'worker', engine: 'claude' })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['agents', 'spawn', 'demo', 'worker', '--role', 'runtime']);

    const [url, init] = calls(fetchMock)[0]!;
    expect(url).toBe('http://localhost:9100/api/agent-teams/demo/agents');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-secret');
    expect(JSON.parse(String(init.body))).toMatchObject({
      name: 'worker',
      role: 'runtime',
      engine: 'claude',
    });
  });

  it('dispatch creates an assigned task and sends a start message', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks')) return jsonResponse({ id: 42, subject: 'Fix bus', owner: 'bridge-runtime', status: 'pending' }, 201);
      if (url.endsWith('/messages')) return jsonResponse({ id: 9, toName: 'bridge-runtime', body: 'Start task #42' }, 201);
      return jsonResponse({ error: 'unexpected' }, 500);
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run([
      'dispatch',
      'luckagent-core-chat',
      'bridge-runtime',
      'Fix bus',
      '--description',
      'Use relay.',
    ]);

    expect(calls(fetchMock)).toHaveLength(2);
    expect(calls(fetchMock)[0]![0]).toBe('http://localhost:9100/api/agent-teams/luckagent-core-chat/tasks');
    expect(JSON.parse(String(calls(fetchMock)[0]![1].body))).toEqual({
      subject: 'Fix bus',
      description: 'Use relay.',
      owner: 'bridge-runtime',
    });
    expect(calls(fetchMock)[1]![0]).toBe('http://localhost:9100/api/agent-teams/luckagent-core-chat/messages');
    const messageBody = JSON.parse(String(calls(fetchMock)[1]![1].body));
    expect(messageBody).toMatchObject({
      toName: 'bridge-runtime',
      fromName: 'lead',
      summary: 'Task #42: Fix bus',
    });
    expect(messageBody.body).toContain('Start task #42');
    expect(stdout.mock.calls.map((c) => String(c[0])).join('')).toContain('"task"');
  });

  it('dispatch can print a concise plain summary', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks')) return jsonResponse({ id: 42, subject: 'Fix bus', owner: 'bridge-runtime', status: 'pending' }, 201);
      if (url.endsWith('/messages')) return jsonResponse({ id: 9, toName: 'bridge-runtime', body: 'Start task #42' }, 201);
      return jsonResponse({ error: 'unexpected' }, 500);
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['dispatch', 'luckagent-core-chat', 'bridge-runtime', 'Fix bus', '--plain']);

    const printed = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(printed).toContain('Dispatched task #42 to bridge-runtime: Fix bus');
    expect(printed).toContain('Message #9 sent to bridge-runtime');
    expect(printed).not.toContain('"task"');
  });

  it('next returns unread messages and open assigned tasks, then marks read with --read', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/messages?')) return jsonResponse({ messages: [{ id: 1, toName: 'worker', body: 'ping' }] });
      if (url.endsWith('/tasks')) {
        return jsonResponse({
          tasks: [
            { id: 2, owner: 'worker', status: 'pending', subject: 'owned' },
            { id: 3, owner: 'other', status: 'pending', subject: 'other' },
            { id: 4, owner: 'worker', status: 'completed', subject: 'done' },
          ],
        });
      }
      if (url.includes('/messages/read')) return jsonResponse({ read: 1 });
      return jsonResponse({ error: 'unexpected' }, 500);
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['next', 'demo', 'worker', '--read']);

    expect(calls(fetchMock).map(([url]) => url)).toEqual([
      'http://localhost:9100/api/agent-teams/demo/messages?to=worker&unread=1',
      'http://localhost:9100/api/agent-teams/demo/tasks',
      'http://localhost:9100/api/agent-teams/demo/messages/read?to=worker',
    ]);
    const printed = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(printed).toContain('"unreadMessages"');
    expect(printed).toContain('"assignedTasks"');
    expect(printed).toContain('"id": 2');
    expect(printed).not.toContain('"id": 3');
  });

  it('status, tasks list, runs list, and inbox support concise summaries', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'http://localhost:9100/api/agent-teams/demo') {
        return jsonResponse({
          team: { name: 'demo', status: 'active', description: 'Demo team' },
          agents: [{ name: 'worker', status: 'idle', engine: 'claude' }],
          tasks: [{ id: 1, owner: 'worker', status: 'pending', subject: 'Ship CLI' }],
          unreadMessages: 2,
          runs: [{ id: 'run-1', agentName: 'worker', status: 'completed', output: 'done' }],
        });
      }
      if (url === 'http://localhost:9100/api/agent-teams/demo/tasks') {
        return jsonResponse({ tasks: [{ id: 1, owner: 'worker', status: 'pending', subject: 'Ship CLI' }] });
      }
      if (url === 'http://localhost:9100/api/agent-teams/demo/runs') {
        return jsonResponse({ runs: [{ id: 'run-1', agentName: 'worker', status: 'completed', output: 'done' }] });
      }
      if (url === 'http://localhost:9100/api/agent-teams/demo/messages?to=worker&unread=1') {
        return jsonResponse({ messages: [{ id: 3, fromName: 'lead', toName: 'worker', body: 'please start' }] });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['status', 'demo', '--summary']);
    await mod.run(['tasks', 'list', 'demo', '--summary']);
    await mod.run(['runs', 'list', 'demo', '--summary']);
    await mod.run(['inbox', 'demo', 'worker', '--unread', '--summary']);

    const printed = stdout.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('Team: demo [active]');
    expect(printed).toContain('Tasks: 1 total, 1 open');
    expect(printed).toContain('Runs: 1 total, 0 running');
    expect(printed).toContain('Inbox: 1 messages');
    expect(printed).toContain('#3 from lead please start');
  });

  it('tasks claim uses LUCKAGENT_TEAM_AGENT when owner is omitted', async () => {
    process.env.LUCKAGENT_TEAM_AGENT = 'worker';
    const fetchMock = vi.fn(async () => jsonResponse({ id: 5, owner: 'worker', status: 'in_progress' })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['tasks', 'claim', 'demo', '5']);

    expect(calls(fetchMock)[0]![0]).toBe('http://localhost:9100/api/agent-teams/demo/tasks/5');
    expect(calls(fetchMock)[0]![1].method).toBe('PATCH');
    expect(JSON.parse(String(calls(fetchMock)[0]![1].body))).toEqual({
      status: 'in_progress',
      owner: 'worker',
    });
  });

  it('tasks done, block, and reopen map to concise task updates', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const mod = await importFresh();
    await mod.run(['tasks', 'done', 'demo', '7', 'implemented']);
    await mod.run(['tasks', 'block', 'demo', '8', 'waiting', 'for', 'token', '--blocked-by', '7,9']);
    await mod.run(['tasks', 'reopen', 'demo', '9']);

    expect(JSON.parse(String(calls(fetchMock)[0]![1].body))).toEqual({
      status: 'completed',
      result: 'implemented',
    });
    expect(JSON.parse(String(calls(fetchMock)[1]![1].body))).toEqual({
      status: 'pending',
      blockedBy: [7, 9],
      result: 'Blocked: waiting for token',
    });
    expect(JSON.parse(String(calls(fetchMock)[2]![1].body))).toEqual({
      status: 'pending',
    });
  });
});

describe('luckagent teams dispatch --id / --description - / wait', () => {
  it('dispatch --id prints only the task id', async () => {
    const fetchMock = vi.fn(async (url: string) => url.endsWith('/tasks')
      ? jsonResponse({ id: 7, subject: 'Fix', owner: 'worker', status: 'pending' })
      : jsonResponse({ id: 1, toName: 'worker' })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: any) => { out.push(String(c)); return true; });
    const mod = await importFresh();
    await mod.run(['dispatch', 'demo', 'worker', 'Fix', '--description', 'short', '--id']);
    expect(out.join('')).toBe('7\n');
  });

  it('--description - reads stdin and does not leak "-" into the subject', async () => {
    vi.doMock('node:fs', async (orig) => {
      const actual = await orig<typeof import('node:fs')>();
      return { ...actual, readFileSync: ((fd: any, enc: any) => fd === 0 ? '目标：改文档\n验收：npx vitest run\n' : actual.readFileSync(fd, enc)) as typeof actual.readFileSync };
    });
    const fetchMock = vi.fn(async (url: string) => url.endsWith('/tasks')
      ? jsonResponse({ id: 3, subject: 'Task', owner: 'worker', status: 'pending' })
      : jsonResponse({ id: 1, toName: 'worker' })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const mod = await importFresh();
    await mod.run(['dispatch', 'demo', 'worker', 'Task', '--description', '-', '--id']);
    const body = JSON.parse(String(calls(fetchMock)[0][1].body));
    expect(body).toMatchObject({ subject: 'Task', description: '目标：改文档\n验收：npx vitest run' });
    vi.doUnmock('node:fs');
  });

  it('wait polls until completed, prints compact (truncated) reports, exit code 0', async () => {
    let gets = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks/1')) {
        gets += 1;
        return jsonResponse(gets < 2
          ? { id: 1, subject: 'A', owner: 'worker', status: 'in_progress' }
          : { id: 1, subject: 'A', owner: 'worker', status: 'completed', result: 'x'.repeat(150) });
      }
      return jsonResponse({ id: 2, subject: 'B', owner: 'checker', status: 'completed', result: 'B done' });
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: any) => { out.push(String(c)); return true; });
    process.exitCode = undefined;
    const mod = await importFresh();
    await mod.run(['wait', 'demo', '1', '2', '--interval', '1', '--max-chars', '100']);
    const text = out.join('');
    expect(text).toMatch(/^waited \ds\n/);
    expect(text).toContain('=== #1 completed @worker A\n' + 'x'.repeat(100) + '\n...[truncated, 150 chars total: luckagent teams tasks get demo 1]');
    expect(text).toContain('=== #2 completed @checker B\nB done');
    expect(gets).toBe(2);
    expect(process.exitCode).toBeUndefined();
  }, 10_000);

  it('wait: blocked → exit 1; failed-and-requeued keeps waiting until timeout → exit 2', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: any) => { out.push(String(c)); return true; });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 1, subject: 'A', owner: 'worker', status: 'pending', result: 'Blocked: need creds' })) as unknown as typeof fetch);
    process.exitCode = undefined;
    let mod = await importFresh();
    await mod.run(['wait', 'demo', '1']);
    expect(out.join('')).toContain('=== #1 blocked @worker A\nBlocked: need creds');
    expect(process.exitCode).toBe(1);

    out.length = 0;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 1, subject: 'A', owner: 'worker', status: 'pending', result: 'Run r1 failed: boom' })) as unknown as typeof fetch);
    process.exitCode = undefined;
    mod = await importFresh();
    await mod.run(['wait', 'demo', '1', '--timeout', '1', '--interval', '1']);
    expect(out.join('')).toMatch(/^waited \ds \(timeout\)/);
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
  }, 10_000);
});
