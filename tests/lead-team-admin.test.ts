import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { AgentTeamStore } from '../src/agent-teams/team-store.js';
import { ensureLeadTeam, leadTeamNameFor, parseLeadTeamInput } from '../src/api/lead-team-admin.js';
import { addBot, readBotsConfig, updateBot } from '../src/api/bots-config-writer.js';
import { handleBotRoutes } from '../src/api/routes/bot-routes.js';

/**
 * [design-note X] Lead mode from the admin console: the bot form sends
 * `leadTeam` ({ team?, rolloverAtTokens? } to enable, '' to disable); the
 * server validates it, writes bots.json and creates a missing team with the
 * default worker + checker on DeepSeek.
 */

const logger: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger };

let dir: string;
let store: AgentTeamStore;
let cfgPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-admin-'));
  store = new AgentTeamStore(logger, path.join(dir, 'teams.db'));
  cfgPath = path.join(dir, 'bots.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ feishuBots: [] }));
  addBot(cfgPath, 'feishu', {
    name: 'LuckBot', feishuAppId: 'cli_x', feishuAppSecret: 's', defaultWorkingDirectory: path.join(dir, 'LuckBot'),
  } as any);
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseLeadTeamInput', () => {
  it('absent / disable / enable with convention name / explicit values', () => {
    expect(parseLeadTeamInput({}, 'LuckBot')).toEqual({ kind: 'absent' });
    for (const v of ['', null, false]) expect(parseLeadTeamInput({ leadTeam: v }, 'LuckBot')).toEqual({ kind: 'disable' });
    expect(parseLeadTeamInput({ leadTeam: {} }, 'LuckBot')).toEqual({ kind: 'enable', value: { team: 'luckbot-team' } });
    expect(parseLeadTeamInput({ leadTeam: true }, 'LuckBot')).toEqual({ kind: 'enable', value: { team: 'luckbot-team' } });
    expect(parseLeadTeamInput({ leadTeam: { team: ' ops ', rolloverAtTokens: 0 } }, 'LuckBot'))
      .toEqual({ kind: 'enable', value: { team: 'ops', rolloverAtTokens: 0 } });
    expect(parseLeadTeamInput({ leadTeam: 'ds-v2' }, 'LuckBot')).toEqual({ kind: 'enable', value: { team: 'ds-v2' } });
    expect(leadTeamNameFor('HRbot')).toBe('hrbot-team');
  });

  it('rejects bad team names and bad thresholds', () => {
    expect(parseLeadTeamInput({ leadTeam: { team: 'a b' } }, 'LuckBot').kind).toBe('error');
    expect(parseLeadTeamInput({ leadTeam: { rolloverAtTokens: -5 } }, 'LuckBot').kind).toBe('error');
    expect(parseLeadTeamInput({ leadTeam: { rolloverAtTokens: 'lots' } }, 'LuckBot').kind).toBe('error');
    expect(parseLeadTeamInput({ leadTeam: 42 }, 'LuckBot').kind).toBe('error');
  });
});

describe('ensureLeadTeam', () => {
  it('creates a missing team with worker + checker on deepseek, leaves an existing one alone', () => {
    expect(ensureLeadTeam(store, 'luckbot-team', 'LuckBot')).toBe(true);
    expect(store.getTeam('luckbot-team')?.status).toBe('active');
    expect(store.listAgents('luckbot-team').map((a) => [a.name, a.role, a.engine]))
      .toEqual(expect.arrayContaining([['worker', 'worker', 'deepseek'], ['checker', 'checker', 'deepseek']]));

    store.createTeam('ops', 'existing');
    expect(ensureLeadTeam(store, 'ops', 'LuckBot')).toBe(false);
    expect(store.listAgents('ops')).toEqual([]);
  });
});

describe('updateBot replaces leadTeam wholesale', () => {
  it('a dropped rolloverAtTokens goes back to default; other nested blocks still deep-merge', () => {
    updateBot(cfgPath, 'LuckBot', { leadTeam: { team: 'luckbot-team', rolloverAtTokens: 60_000 }, deepseek: { apiKey: 'k', model: 'm' } });
    updateBot(cfgPath, 'LuckBot', { leadTeam: { team: 'luckbot-team' }, deepseek: { model: 'm2' } });
    const entry = readBotsConfig(cfgPath).feishuBots![0] as any;
    expect(entry.leadTeam).toEqual({ team: 'luckbot-team' });
    expect(entry.deepseek).toEqual({ apiKey: 'k', model: 'm2' });
    updateBot(cfgPath, 'LuckBot', { leadTeam: '' });
    expect((readBotsConfig(cfgPath).feishuBots![0] as any).leadTeam).toBeUndefined();
  });
});

describe('PUT/POST /api/bots with leadTeam', () => {
  async function call(method: string, url: string, body: unknown, withStore = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as any;
    req.headers = { 'content-type': 'application/json' };
    let status = 0;
    let payload = '';
    const res: any = {
      writeHead: (s: number) => { status = s; },
      setHeader: () => {},
      end: (b: string) => { payload = b; },
    };
    const ctx: any = { registry: { get: () => undefined }, logger, botsConfigPath: cfgPath, agentTeamStore: withStore ? store : undefined };
    await handleBotRoutes(ctx, req, res, method, url);
    return { status, body: JSON.parse(payload || '{}') };
  }

  it('enabling with an empty team name writes the convention team and creates it', async () => {
    const r = await call('PUT', '/api/bots/LuckBot', { leadTeam: { rolloverAtTokens: 80000 } });
    expect(r.status).toBe(200);
    expect(r.body.createdTeam).toBe('luckbot-team');
    expect((readBotsConfig(cfgPath).feishuBots![0] as any).leadTeam).toEqual({ team: 'luckbot-team', rolloverAtTokens: 80000 });
    expect(store.listAgents('luckbot-team')).toHaveLength(2);

    const again = await call('PUT', '/api/bots/LuckBot', { leadTeam: { team: 'luckbot-team' } });
    expect(again.body.createdTeam).toBeUndefined();
  });

  it('disabling removes leadTeam but keeps the team', async () => {
    await call('PUT', '/api/bots/LuckBot', { leadTeam: {} });
    const r = await call('PUT', '/api/bots/LuckBot', { leadTeam: '' });
    expect(r.status).toBe(200);
    expect((readBotsConfig(cfgPath).feishuBots![0] as any).leadTeam).toBeUndefined();
    expect(store.getTeam('luckbot-team')).toBeDefined();
  });

  it('rejects invalid input, a missing store, and never creates a team for an unknown bot', async () => {
    expect((await call('PUT', '/api/bots/LuckBot', { leadTeam: { team: 'bad name' } })).status).toBe(400);
    expect((await call('PUT', '/api/bots/LuckBot', { leadTeam: {} }, false)).status).toBe(503);
    expect((await call('PUT', '/api/bots/Nobody', { leadTeam: {} })).status).toBe(404);
    expect(store.getTeam('nobody-team')).toBeUndefined();
    expect((readBotsConfig(cfgPath).feishuBots![0] as any).leadTeam).toBeUndefined();
  });

  it('creating a bot with lead mode on writes leadTeam and creates the team', async () => {
    const r = await call('POST', '/api/bots', {
      name: 'HRbot', feishuAppId: 'cli_hr', feishuAppSecret: 's', defaultWorkingDirectory: path.join(dir, 'HRbot'),
      leadTeam: {},
    });
    expect(r.status).toBe(201);
    expect(r.body.createdTeam).toBe('hrbot-team');
    const entry = readBotsConfig(cfgPath).feishuBots!.find((b: any) => b.name === 'HRbot') as any;
    expect(entry.leadTeam).toEqual({ team: 'hrbot-team' });
  });
});
