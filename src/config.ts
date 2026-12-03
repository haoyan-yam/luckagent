import { normalizeLeadTeam, type LeadTeamConfig } from './agent-teams/lead-mode.js';
import * as dotenv from 'dotenv';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyModelConnection, type ModelConnection } from './model-connections.js';
import type { AgentTeamConfig } from './agent-teams/team-store.js';
import { applyAppTimezone } from './utils/timezone.js';

/**
 * Keys already present in the process environment before any env file was
 * applied (e.g. exported in the shell that started PM2). .env never overrides
 * these — the admin console uses this to warn that editing .env won't apply.
 */
export const ORIGINAL_ENV_KEYS: ReadonlySet<string> = new Set(Object.keys(process.env));

function loadEnvFiles(): void {
  const originalEnv = ORIGINAL_ENV_KEYS;
  const defaultEnvFiles = [
    process.env.LUCKAGENT_DEFAULT_ENV_FILE,
    '/etc/luckagent/default.env',
    path.join(os.homedir(), '.luckagent', 'default.env'),
    path.resolve('.env.defaults'),
  ].filter((p): p is string => !!p);

  const applyEnvFile = (envPath: string, canOverrideDefaults: boolean) => {
    if (!fs.existsSync(envPath)) return;
    const parsed = dotenv.parse(fs.readFileSync(envPath));
    for (const [key, value] of Object.entries(parsed)) {
      if (originalEnv.has(key)) {
        continue;
      }
      if (canOverrideDefaults || process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  };

  for (const envPath of defaultEnvFiles) {
    applyEnvFile(envPath, false);
  }
  applyEnvFile(path.resolve('.env'), true);
}

loadEnvFiles();
// Pin the app timezone before anything formats a date (host may be in another zone).
applyAppTimezone();

/** Agent engine backing a bot. */
export type EngineName = 'claude' | 'deepseek' | 'minimax';

/** Shared config fields used by MessageBridge and Executors (platform-agnostic). */
export interface BotConfigBase {
  name: string;
  description?: string;
  specialties?: string[];
  icon?: string;
  maxConcurrentTasks?: number;
  budgetLimitDaily?: number;
  ttsVoice?: string;
  voiceReply?: VoiceReplyConfig;
  /**
   * Visibility in the luckagent-core agent bus. When true (default), the bridge
   * registers this bot in the central agent registry so other bridges/CLIs
   * can discover and talk to it. When false, the bot is local-only — its
   * row is either absent from the registry or marked hidden, and peers
   * cannot resolve its URL via `GET /api/agents`.
   *
   * Replaces the previous per-bot `talkSecret` — visibility itself is the
   * permission (only registered bots are reachable, ownership of the
   * credential controls who can register/hide them).
   */
  visible?: boolean;
  /**
   * Default shared flag for `luckagent memory create` when no explicit
   * `--share` / `--no-share` is given. When true (default), new docs are
   * cross-bot readable (`shared:true`); when false, new docs are private to
   * the author's namespace (`shared:false`). The write path still defaults to
   * the caller's own `/users/...` namespace unless `--path` / `--folder` is
   * explicitly passed. Omitting the field in bots.json leaves the server-side
   * value sticky — `luckagent memory visibility` CLI toggles are preserved
   * across bridge restarts. Setting an explicit value in bots.json pins it and
   * the bridge re-asserts it on every bulk-register.
   */
  memoryPublic?: boolean;
  /** Agent engine. Defaults to 'claude' unless LUCKAGENT_ENGINE or bots.json overrides it. */
  engine?: EngineName;
  claude: {
    defaultWorkingDirectory: string;
    maxTurns: number | undefined;
    maxBudgetUsd: number | undefined;
    model: string | undefined;
    /** Explicit Anthropic API key. When set, child Claude Code processes use this
     *  key instead of ~/.claude/.credentials.json. Supports cc-switch compatibility:
     *  leave unset to let Claude Code resolve auth dynamically. */
    apiKey: string | undefined;
    connection?: ModelConnection | 'local';
    outputsBaseDir: string;
    downloadsDir: string;
    /**
     * Which backend drives Claude Code turns:
     *   - 'pty' (default) — a real interactive `claude` TUI driven over a PTY,
     *                       with structured output reconstructed from the
     *                       session jsonl. Keeps Claude Code SUBSCRIPTION
     *                       billing after the mid-June 2026 Agent-SDK cutoff
     *                       (routed through TeamClaude for Max-account load
     *                       balancing). Only applies to the persistent executor.
     *   - 'sdk'           — the legacy Agent SDK `query()`. Opt-out fallback;
     *                       loses subscription billing after the June 2026 cutoff.
     * Per-bot field (or env CLAUDE_BACKEND=sdk) overrides back to the SDK path.
     */
    backend: 'sdk' | 'pty';
  };
  /**
   * DeepSeek-specific overrides. Populated from DEEPSEEK_* env / bot config whenever present (used only when the effective engine is deepseek).
   * DeepSeek runs through the Claude engine pointed at DeepSeek's official
   * Anthropic-compatible endpoint — no extra CLI needed, only an API key.
   */
  deepseek?: {
    /** DeepSeek API key (falls back to env DEEPSEEK_API_KEY). */
    apiKey?: string;
    /** Model id (default deepseek-flash = V4.1 Flash 1017, native vision; or deepseek-v4-pro). */
    model?: string;
    /** Anthropic-compatible endpoint (default https://api.deepseek.com/anthropic). */
    baseUrl?: string;
  };
  /** MiniMax（Anthropic 兼容端点，与 deepseek 同构）。 */
  minimax?: {
    apiKey?: string;
    model?: string;
    baseUrl?: string;
  };
  /**
   * Stage 4 — the persistent Claude process pool (DEFAULT ON; env/bot config
   * can force it off). When enabled,
   * each chatId is backed by a long-lived Claude Code process (managed by
   * ExecutorRegistry) instead of spawning a fresh process per turn.
   *
   * Benefits:
   *   - Agent Teams teammates survive between user messages
   *   - /goal multi-turn auto-drive works (Stop hook fires the next turn)
   *   - /background tasks and agentProgressSummaries actually persist
   *
   * Per-bot field overrides the global LUCKAGENT_PERSISTENT_EXECUTOR env var
   * (true here forces on, false here forces off). Applies when the effective
   * bot's engine is 'claude'.
   */
  persistentExecutor?: {
    enabled?: boolean;
    /** Idle timeout (ms) before the executor self-shuts. 0 disables. Default 30 min. */
    idleTimeoutMs?: number;
    /** Max concurrent executors per bot (LRU-evicted past this). Default 20. */
    maxConcurrent?: number;
  };
  /**
   * [design-note X] Lead mode: this bot coordinates the given resident Agent
   * Team and keeps its own token use low (compact lead rules in the system
   * prompt; session rolled over once context passes `rolloverAtTokens`).
   */
  leadTeam?: LeadTeamConfig;
}

export interface VoiceReplyConfig {
  enabled?: boolean;
  provider?: string;
  voice?: string;
  maxChars?: number;
  summaryProvider?: 'none' | 'openai';
  summaryModel?: string;
}

/** Feishu bot config (extends base with Feishu credentials). */
export interface BotConfig extends BotConfigBase {
  feishu: {
    appId: string;
    appSecret: string;
  };
  /** When true, respond to all messages in group chats without requiring @mention. */
  groupNoMention?: boolean;
  /**
   * [design-note S] When true, private (p2p) chats also require an @mention,
   * and 2-member groups lose their "private-like" exemption (they follow the
   * normal group rules). Unset = upstream behaviour: DMs answer directly.
   */
  privateRequireMention?: boolean;
  /** When true, ignore private (1-on-1) chats entirely; bot only works in group chats. */
  groupOnly?: boolean;
  /** open_ids allowed to private-chat even when groupOnly is on (e.g. the admin). */
  groupOnlyAllowUsers?: string[];
}

export interface PeerConfig {
  name: string;
  url: string;
  secret?: string;
}

export interface AppConfig {
  feishuBots: BotConfig[];
  /** Dedicated Feishu service app for wiki sync & doc reader (independent of chat bots). */
  feishuService?: {
    appId: string;
    appSecret: string;
  };
  log: {
    level: string;
  };
  api: {
    port: number;
    secret?: string;
  };
  /** Peer Luckagent instances for cross-instance bot discovery and task delegation. */
  peers: PeerConfig[];
  /** Resident Luckagent Agent Teams reconciled into the bridge runtime. */
  agentTeams: AgentTeamConfig[];
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/** Default root for bot workspaces (`<root>/<botName>`), kept unexpanded so bots.json stays portable. */
export const DEFAULT_PROJECTS_DIR = '~/projects';

/**
 * Root under which new bot workspaces and the shared workspace CLAUDE.md live.
 * Set by install.sh as LUCKAGENT_PROJECTS_DIR (default ~/projects). Returned as
 * configured (possibly `~`-prefixed); callers that touch the disk expand it.
 */
export function projectsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.LUCKAGENT_PROJECTS_DIR?.trim() ?? '';
  const trimmed = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  return trimmed || DEFAULT_PROJECTS_DIR;
}

/** Default working directory for a new bot: `<projectsRoot>/<name>`. */
export function defaultWorkDirFor(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${projectsRoot(env)}/${name}`;
}

export function expandUserPath(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  if (!value) return value;
  // Resolve relative paths (".", "./x", "x/y") to absolute. Required because
  // the PTY backend derives a session's jsonl path by escaping cwd
  // (cwd.replace(/\//g,'-')); a relative cwd like "." escapes to "." and the
  // scanner tails a non-existent dir → claude runs but the Feishu card renders
  // BLANK. (Seen 2026-05-30: the `luckagent` bot's defaultWorkingDirectory was
  // ".".) Absolute paths pass through unchanged.
  return path.isAbsolute(value) ? value : path.resolve(value);
}

// --- Feishu JSON entry (used in bots.json) ---

/** Fields shared across all bot JSON entries (engine selection and engine overrides). */
export interface DeepseekJsonConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

interface EngineJsonFields {
  engine?: EngineName;
  deepseek?: DeepseekJsonConfig;
  /** MiniMax（Anthropic 兼容端点）overrides in bots.json. Same shape as deepseek. */
  minimax?: DeepseekJsonConfig;
  /** Claude turn backend: 'pty' (default) or 'sdk' (legacy opt-out). Overrides env CLAUDE_BACKEND. */
  backend?: 'sdk' | 'pty';
}

export interface FeishuBotJsonEntry extends EngineJsonFields {
  modelConnection?: string;
  name: string;
  description?: string;
  specialties?: string[];
  icon?: string;
  maxConcurrentTasks?: number;
  budgetLimitDaily?: number;
  ttsVoice?: string;
  voiceReply?: VoiceReplyConfig;
  /** See BotConfigBase.visible — defaults to true if omitted. */
  visible?: boolean;
  /** See BotConfigBase.memoryPublic — defaults to true if omitted. */
  memoryPublic?: boolean;
  feishuAppId: string;
  feishuAppSecret: string;
  defaultWorkingDirectory: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  model?: string;
  apiKey?: string;
  outputsBaseDir?: string;
  downloadsDir?: string;
  /** When true, respond to all messages in group chats without requiring @mention. */
  groupNoMention?: boolean;
  /**
   * [design-note S] When true, private (p2p) chats also require an @mention,
   * and 2-member groups lose their "private-like" exemption (they follow the
   * normal group rules). Unset = upstream behaviour: DMs answer directly.
   */
  privateRequireMention?: boolean;
  /** When true, ignore private (1-on-1) chats entirely; bot only works in group chats. */
  groupOnly?: boolean;
  /** open_ids allowed to private-chat even when groupOnly is on (e.g. the admin). */
  groupOnlyAllowUsers?: string[];
  /** See BotConfigBase.leadTeam. A bare string is shorthand for `{ team }`. */
  leadTeam?: LeadTeamConfig | string;
}

function feishuBotFromJson(entry: FeishuBotJsonEntry): BotConfig {
  return {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.specialties?.length ? { specialties: entry.specialties } : {}),
    ...(entry.icon ? { icon: entry.icon } : {}),
    ...(entry.maxConcurrentTasks != null ? { maxConcurrentTasks: entry.maxConcurrentTasks } : {}),
    ...(entry.budgetLimitDaily != null ? { budgetLimitDaily: entry.budgetLimitDaily } : {}),
    ...(entry.ttsVoice ? { ttsVoice: entry.ttsVoice } : {}),
    ...(entry.voiceReply ? { voiceReply: entry.voiceReply } : {}),
    ...(entry.visible !== undefined ? { visible: entry.visible } : {}),
    ...(entry.memoryPublic !== undefined ? { memoryPublic: entry.memoryPublic } : {}),
    ...(entry.groupNoMention ? { groupNoMention: true } : {}),
    ...(entry.privateRequireMention ? { privateRequireMention: true } : {}),
    ...(entry.groupOnly ? { groupOnly: true } : {}),
    ...(entry.groupOnlyAllowUsers?.length ? { groupOnlyAllowUsers: entry.groupOnlyAllowUsers } : {}),
    ...(normalizeLeadTeam(entry.leadTeam) ? { leadTeam: normalizeLeadTeam(entry.leadTeam) } : {}),
    ...(entry.engine ? { engine: entry.engine } : {}),
    ...(buildDeepseekConfig(entry.deepseek) ? { deepseek: buildDeepseekConfig(entry.deepseek) } : {}),
    ...(buildMinimaxConfig(entry.minimax) ? { minimax: buildMinimaxConfig(entry.minimax) } : {}),
    feishu: {
      appId: entry.feishuAppId,
      appSecret: entry.feishuAppSecret,
    },
    claude: buildClaudeConfig(entry),
  };
}

// --- Shared Claude config builder ---

function buildClaudeConfig(entry: {
  defaultWorkingDirectory: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  model?: string;
  apiKey?: string;
  outputsBaseDir?: string;
  downloadsDir?: string;
  backend?: 'sdk' | 'pty';
}): BotConfigBase['claude'] {
  const backendEnv = process.env.CLAUDE_BACKEND;
  return {
    defaultWorkingDirectory: expandUserPath(entry.defaultWorkingDirectory),
    backend: entry.backend ?? (backendEnv === 'sdk' ? 'sdk' : 'pty'),
    maxTurns: entry.maxTurns ?? (process.env.CLAUDE_MAX_TURNS ? parseInt(process.env.CLAUDE_MAX_TURNS, 10) : undefined),
    maxBudgetUsd: entry.maxBudgetUsd ?? (process.env.CLAUDE_MAX_BUDGET_USD ? parseFloat(process.env.CLAUDE_MAX_BUDGET_USD) : undefined),
    // No hardcoded fallback: leaving model unset lets the Claude CLI/SDK pick
    // the PLAN-APPROPRIATE default (Pro → Opus 5, Max → Fable 5, …). Forcing
    // fable-5 made Pro subscriptions silently downgrade to sonnet-5 instead
    // of the opus-5 their plan actually serves (field-verified).
    model: entry.model || process.env.CLAUDE_MODEL || process.env.ANTHROPIC_MODEL || undefined,
    apiKey: entry.apiKey || undefined,
    outputsBaseDir: entry.outputsBaseDir || process.env.OUTPUTS_BASE_DIR || path.join(os.tmpdir(), `luckagent-outputs-${os.userInfo().username}`),
    // Convention: chat attachments land in <workDir>/inputs (persistent),
    // matching the workspace rules in src/workspace/PROJECTS-CLAUDE.md.
    downloadsDir: expandUserPath(entry.downloadsDir || process.env.DOWNLOADS_DIR || path.join(expandUserPath(entry.defaultWorkingDirectory), 'inputs')),
  };
}

function buildMinimaxConfig(entry?: DeepseekJsonConfig): BotConfigBase['minimax'] | undefined {
  const cfg: BotConfigBase['minimax'] = {
    ...(process.env.MINIMAX_API_KEY ? { apiKey: process.env.MINIMAX_API_KEY } : {}),
    ...(process.env.MINIMAX_MODEL ? { model: process.env.MINIMAX_MODEL } : {}),
    ...(process.env.MINIMAX_BASE_URL ? { baseUrl: process.env.MINIMAX_BASE_URL } : {}),
    ...(entry ?? {}),
  };
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

function buildDeepseekConfig(entry?: DeepseekJsonConfig): BotConfigBase['deepseek'] | undefined {
  const cfg: BotConfigBase['deepseek'] = {
    ...(process.env.DEEPSEEK_API_KEY ? { apiKey: process.env.DEEPSEEK_API_KEY } : {}),
    ...(process.env.DEEPSEEK_MODEL ? { model: process.env.DEEPSEEK_MODEL } : {}),
    ...(process.env.DEEPSEEK_BASE_URL ? { baseUrl: process.env.DEEPSEEK_BASE_URL } : {}),
    ...(entry ?? {}),
  };
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

// --- Single-bot env var mode ---

function feishuBotFromEnv(): BotConfig {
  return {
    name: 'default',
    ...(process.env.LUCKAGENT_ENGINE ? { engine: process.env.LUCKAGENT_ENGINE as EngineName } : {}),
    feishu: {
      appId: required('FEISHU_APP_ID'),
      appSecret: required('FEISHU_APP_SECRET'),
    },
    claude: {
      defaultWorkingDirectory: expandUserPath(required('CLAUDE_DEFAULT_WORKING_DIRECTORY')),
      maxTurns: process.env.CLAUDE_MAX_TURNS ? parseInt(process.env.CLAUDE_MAX_TURNS, 10) : undefined,
      maxBudgetUsd: process.env.CLAUDE_MAX_BUDGET_USD ? parseFloat(process.env.CLAUDE_MAX_BUDGET_USD) : undefined,
      model: process.env.CLAUDE_MODEL || undefined,
      apiKey: undefined,
      outputsBaseDir: process.env.OUTPUTS_BASE_DIR || path.join(os.tmpdir(), `luckagent-outputs-${os.userInfo().username}`),
      downloadsDir: process.env.DOWNLOADS_DIR || path.join(expandUserPath(required('CLAUDE_DEFAULT_WORKING_DIRECTORY')), 'inputs'),
      backend: process.env.CLAUDE_BACKEND === 'sdk' ? 'sdk' : 'pty',
    },
  };
}

// --- New bots.json format ---

export interface PeerJsonEntry {
  name: string;
  url: string;
  secret?: string;
}

export interface BotsJsonNewFormat {
  modelConnections?: ModelConnection[];
  defaultModelConnection?: string;
  feishuBots?: FeishuBotJsonEntry[];
  peers?: PeerJsonEntry[];
  agentTeams?: AgentTeamConfig[];
}

export function loadAppConfig(): AppConfig {
  const botsConfigPath = process.env.BOTS_CONFIG;

  let feishuBots: BotConfig[] = [];
  let agentTeams: AgentTeamConfig[] = [];
  let parsedConfig: unknown;

  if (botsConfigPath) {
    const resolved = path.resolve(botsConfigPath);
    const raw = fs.readFileSync(resolved, 'utf-8');
    const parsed = JSON.parse(raw);
    parsedConfig = parsed;

    if (Array.isArray(parsed)) {
      // Old format: array of feishu bot entries (backward compatible)
      feishuBots = (parsed as FeishuBotJsonEntry[]).map(feishuBotFromJson);
    } else if (parsed && typeof parsed === 'object') {
      // New format: { feishuBots: [...] }
      const cfg = parsed as BotsJsonNewFormat;
      if (cfg.feishuBots) {
        feishuBots = cfg.feishuBots.map(entry => applyModelConnection(feishuBotFromJson(entry), entry, cfg));
      }
      if (cfg.agentTeams) {
        agentTeams = cfg.agentTeams.map(normalizeAgentTeamConfig);
      }
    } else {
      throw new Error(`BOTS_CONFIG file must contain a JSON array or object: ${resolved}`);
    }
  } else {
    // Single-bot mode from environment variables
    if (process.env.FEISHU_APP_ID) {
      feishuBots = [feishuBotFromEnv()];
    }
  }
  // First-run friendliness: an empty bot list is tolerated so the bridge (and
  // its admin console) can start before any Feishu credentials exist. Bots are
  // then added via the admin console and activated by a restart.
  if (feishuBots.length === 0) {
    console.warn('[config] No bot configured yet — starting with an empty bot list. Add bots via the admin console (or bots.json) and restart.');
  }

  const apiPort = process.env.API_PORT ? parseInt(process.env.API_PORT, 10) : 9100;
  const apiSecret = process.env.API_SECRET || undefined;

  // Expose as LUCKAGENT_* env vars so Claude Code skills can read them via shell expansion
  process.env.LUCKAGENT_API_PORT = String(apiPort);
  if (apiSecret) {
    process.env.LUCKAGENT_API_SECRET = apiSecret;
  }

  // Feishu service app for wiki sync & doc reader (falls back to first Feishu bot)
  let feishuService: AppConfig['feishuService'];
  if (process.env.FEISHU_SERVICE_APP_ID && process.env.FEISHU_SERVICE_APP_SECRET) {
    feishuService = {
      appId: process.env.FEISHU_SERVICE_APP_ID,
      appSecret: process.env.FEISHU_SERVICE_APP_SECRET,
    };
  } else if (feishuBots.length > 0) {
    feishuService = {
      appId: feishuBots[0].feishu.appId,
      appSecret: feishuBots[0].feishu.appSecret,
    };
  }

  // Parse peers from JSON config and/or env vars
  const peers: PeerConfig[] = [];
  if (botsConfigPath && parsedConfig && !Array.isArray(parsedConfig)) {
    const cfg = parsedConfig as BotsJsonNewFormat;
    if (cfg.peers) {
      for (const p of cfg.peers) {
        peers.push({ name: p.name, url: p.url.replace(/\/+$/, ''), secret: p.secret });
      }
    }
  }
  if (process.env.LUCKAGENT_PEERS) {
    const urls = process.env.LUCKAGENT_PEERS.split(',').map((u) => u.trim()).filter(Boolean);
    const secrets = (process.env.LUCKAGENT_PEER_SECRETS || '').split(',').map((s) => s.trim());
    const names = (process.env.LUCKAGENT_PEER_NAMES || '').split(',').map((s) => s.trim());
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i].replace(/\/+$/, '');
      if (!peers.some((p) => p.url === url)) {
        const autoName = names[i] || url.replace(/^https?:\/\//, '').replace(/[:.]/g, '-');
        peers.push({ name: autoName, url, secret: secrets[i] || undefined });
      }
    }
  }

  return {
    feishuBots,
    feishuService,
    log: {
      level: process.env.LOG_LEVEL || 'info',
    },
    api: {
      port: apiPort,
      secret: apiSecret,
    },
    peers,
    agentTeams,
  };
}

function normalizeAgentTeamConfig(team: AgentTeamConfig): AgentTeamConfig {
  return {
    name: team.name,
    ...(team.description ? { description: team.description } : {}),
    ...(team.status === 'active' || team.status === 'stopped' ? { status: team.status } : {}),
    ...(Array.isArray(team.chatIds) ? { chatIds: team.chatIds.filter((v): v is string => typeof v === 'string' && !!v.trim()) } : {}),
    ...(Array.isArray(team.displayChatIds) ? { displayChatIds: team.displayChatIds.filter((v): v is string => typeof v === 'string' && !!v.trim()) } : {}),
    ...(Array.isArray(team.agents) ? {
      agents: team.agents
        .filter((agent) => agent && typeof agent.name === 'string' && !!agent.name.trim())
        .map((agent) => ({
          name: agent.name.trim(),
          ...(agent.role ? { role: agent.role } : {}),
          ...(agent.engine === 'claude' || agent.engine === 'deepseek' ? { engine: agent.engine } : {}),
          ...(agent.prompt ? { prompt: agent.prompt } : {}),
          ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
          ...(agent.status === 'idle' || agent.status === 'working' || agent.status === 'stopped' ? { status: agent.status } : {}),
        })),
    } : {}),
    ...(Array.isArray(team.tasks) ? {
      tasks: team.tasks
        .filter((task) => task && typeof task.subject === 'string' && !!task.subject.trim())
        .map((task) => ({
          ...(typeof task.id === 'number' ? { id: task.id } : {}),
          subject: task.subject.trim(),
          ...(task.description ? { description: task.description } : {}),
          ...(task.owner ? { owner: task.owner } : {}),
          ...(Array.isArray(task.blockedBy) ? { blockedBy: task.blockedBy.filter((v): v is number => typeof v === 'number') } : {}),
          ...(task.status === 'pending' || task.status === 'in_progress' || task.status === 'completed' || task.status === 'deleted' ? { status: task.status } : {}),
          ...(task.result ? { result: task.result } : {}),
        })),
    } : {}),
  };
}
