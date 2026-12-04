/**
 * [design-note X] Admin-console support for lead mode (bots.json `leadTeam`).
 *
 * The bot form sends `leadTeam` as `{ team?, rolloverAtTokens? }` to enable,
 * or `''` to disable (updateBot's delete-key convention). An empty team name
 * falls back to the naming convention `<bot name lowercased>-team`; a team
 * that does not exist yet is created with a worker + checker on DeepSeek.
 */
import { normalizeLeadTeam, type LeadTeamConfig } from '../agent-teams/lead-mode.js';
import type { AgentTeamStore } from '../agent-teams/team-store.js';

const TEAM_NAME_RE = /^[\w.-]+$/;

export const DEFAULT_LEAD_MEMBERS = [
  { name: 'worker', role: 'worker' },
  { name: 'checker', role: 'checker' },
] as const;

/** Naming convention: one team per lead bot, `<bot name lowercased>-team`. */
export function leadTeamNameFor(botName: string): string {
  return `${botName.toLowerCase()}-team`;
}

export type LeadTeamInput =
  | { kind: 'absent' }
  | { kind: 'disable' }
  | { kind: 'enable'; value: LeadTeamConfig }
  | { kind: 'error'; error: string };

/** Validate/normalise the `leadTeam` field of a create/update payload. Pure. */
export function parseLeadTeamInput(body: Record<string, unknown>, botName: string): LeadTeamInput {
  if (!('leadTeam' in body)) return { kind: 'absent' };
  const raw = body.leadTeam;
  if (raw === '' || raw === null || raw === undefined || raw === false) return { kind: 'disable' };
  let input: unknown = raw;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const team = typeof obj.team === 'string' ? obj.team.trim() : '';
    input = { ...obj, team: team || leadTeamNameFor(botName) };
  } else if (raw === true) {
    input = { team: leadTeamNameFor(botName) };
  }
  const value = normalizeLeadTeam(input);
  if (!value) return { kind: 'error', error: '指挥模式配置无效' };
  if (!TEAM_NAME_RE.test(value.team)) return { kind: 'error', error: '团队名只能用字母、数字、下划线、点和连字符' };
  const rawTokens = (input as Record<string, unknown>).rolloverAtTokens;
  if (rawTokens !== undefined && rawTokens !== null && rawTokens !== '' && value.rolloverAtTokens === undefined) {
    return { kind: 'error', error: '换会话阈值必须是不小于 0 的数字' };
  }
  return { kind: 'enable', value };
}

/**
 * Make sure the lead team exists. Creates it (active) with the default
 * worker + checker on DeepSeek when missing; an existing team is left as is.
 * Returns true when the team was created.
 */
export function ensureLeadTeam(store: AgentTeamStore, team: string, botName: string): boolean {
  if (store.getTeam(team)) return false;
  store.createTeam(team, `${botName} 指挥模式团队（Claude 指挥，DeepSeek 成员）`);
  for (const member of DEFAULT_LEAD_MEMBERS) {
    store.createAgent(team, { name: member.name, role: member.role, engine: 'deepseek' });
  }
  return true;
}
