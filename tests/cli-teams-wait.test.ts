import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the real `bin/luckagent teams …` python block against a stub bridge,
 * covering `dispatch --id`, `--description -` (stdin) and `wait`.
 */
const CLI = path.resolve(__dirname, '../bin/luckagent');

interface Task { id: number; subject: string; owner?: string; status: string; result?: string; description?: string }

let server: http.Server;
let url = '';
let home = '';
let tasks: Map<number, Task>;
let requests: Array<{ method: string; path: string; body?: any; auth?: string }>;
/** Number of GETs before a task flips to its final state (per id). */
let flipAfter: Map<number, { gets: number; final: Partial<Task> }>;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'la-cli-teams-'));
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, path: req.url!, body, auth: req.headers.authorization });
      const send = (code: number, v: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      const m = req.url!.match(/^\/api\/agent-teams\/([^/]+)\/(tasks|messages)(?:\/(\d+))?$/);
      if (!m) return send(404, { error: 'not found' });
      const [, , kind, id] = m;
      if (kind === 'tasks' && req.method === 'POST') {
        const t: Task = { id: tasks.size + 1, subject: body.subject, owner: body.owner, description: body.description, status: 'pending' };
        tasks.set(t.id, t);
        return send(201, t);
      }
      if (kind === 'messages' && req.method === 'POST') return send(201, { id: 99, toName: body.toName });
      if (kind === 'tasks' && req.method === 'GET' && id) {
        const t = tasks.get(Number(id));
        if (!t) return send(404, { error: 'task not found' });
        const flip = flipAfter.get(t.id);
        if (flip) {
          flip.gets -= 1;
          if (flip.gets <= 0) Object.assign(t, flip.final);
        }
        return send(200, t);
      }
      return send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  tasks = new Map();
  requests = [];
  flipAfter = new Map();
});

/** Async spawn: the stub server lives in this process, so the CLI must not block the event loop. */
function run(args: string[], stdin?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('bash', [CLI, 'teams', ...args], {
      env: { ...process.env, LUCKAGENT_HOME: home, LUCKAGENT_URL: url, API_SECRET: 'test-secret' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });
}

describe('luckagent teams dispatch', () => {
  it('--id prints only the task id', async () => {
    const r = await run(['dispatch', 'demo', 'worker', 'Fix', 'docs', '--description', 'short', '--id']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('1');
    expect(tasks.get(1)).toMatchObject({ subject: 'Fix docs', owner: 'worker', description: 'short' });
    expect(requests[0].auth).toBe('Bearer test-secret');
  });

  it('--description - reads a multi-line description from stdin', async () => {
    const desc = '目标：改文档\n验收：npx vitest run\n含 "引号" 和 $DOLLAR';
    const r = await run(['dispatch', 'demo', 'worker', 'Task', '--description', '-', '--id'], desc);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('1');
    expect(tasks.get(1)?.description).toBe(desc);
    expect(tasks.get(1)?.subject).toBe('Task');
    const msg = requests.find((q) => q.path.endsWith('/messages'));
    expect(msg?.body.body).toContain('验收：npx vitest run');
  });
});

describe('luckagent teams wait', () => {
  it('waits until every task completes, then prints compact reports (exit 0)', async () => {
    tasks.set(1, { id: 1, subject: 'A', owner: 'worker', status: 'in_progress' });
    tasks.set(2, { id: 2, subject: 'B', owner: 'checker', status: 'completed', result: 'B done' });
    flipAfter.set(1, { gets: 2, final: { status: 'completed', result: 'A done\nevidence' } });
    const r = await run(['wait', 'demo', '1', '2', '--interval', '1']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^waited \d+s\n/);
    expect(r.stdout).toContain('=== #1 completed @worker A\nA done\nevidence');
    expect(r.stdout).toContain('=== #2 completed @checker B\nB done');
    expect(requests.filter((q) => q.path === '/api/agent-teams/demo/tasks/1').length).toBeGreaterThanOrEqual(2);
  }, 20_000);

  it('truncates long reports and says how to read the rest', async () => {
    tasks.set(1, { id: 1, subject: 'A', owner: 'worker', status: 'completed', result: 'x'.repeat(500) });
    const r = await run(['wait', 'demo', '1', '--max-chars', '100']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('x'.repeat(100) + '\n...[truncated, 500 chars total: luckagent teams tasks get demo 1]');
    expect(r.stdout).not.toContain('x'.repeat(101));
  });

  it('treats a blocked task as settled and exits 1', async () => {
    tasks.set(1, { id: 1, subject: 'A', owner: 'worker', status: 'pending', result: 'Blocked: need creds' });
    const r = await run(['wait', 'demo', '1']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('=== #1 blocked @worker A\nBlocked: need creds');
  });

  it('keeps waiting on a failed-and-requeued task and exits 2 on timeout', async () => {
    tasks.set(1, { id: 1, subject: 'A', owner: 'worker', status: 'pending', result: 'Run run-1 failed: boom' });
    const r = await run(['wait', 'demo', '1', '--timeout', '1', '--interval', '1']);
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/^waited \ds \(timeout\)/);
    expect(r.stdout).toContain('=== #1 pending @worker A\nRun run-1 failed: boom');
  }, 20_000);

  it('prints usage when no task id is given', async () => {
    const r = await run(['wait', 'demo']);
    expect(r.code).not.toBe(0);
    expect(r.stderr + r.stdout).toContain('Usage: luckagent teams wait');
  });
});
