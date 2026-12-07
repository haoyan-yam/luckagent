import { modelConnectionEngine } from '../../model-connections.js';
import type { BotConfigBase } from '../../config.js';

/**
 * Anthropic-compatible endpoint providers. Each runs through the SAME Claude
 * Code runtime — engine choice only decides which endpoint/key/models get
 * injected. All entries were verified live through the four-gate battery:
 * basic messages / thinking+tool_use loop / vision / a full agent turn with
 * tools writing to disk through our engine path.
 */
export interface CompatProvider {
  /** engine value in bots.json */
  engine: 'deepseek' | 'minimax';
  displayName: string;
  defaultBaseUrl: string;
  defaultModel: string;
  /** UI picker entries (id + short zh note). */
  models: Array<{ id: string; note: string }>;
  /** Global env var carrying the API key. */
  keyEnv: string;
  applyUrl: string;
  /** Whether the DEFAULT model natively understands images. */
  visionNative: boolean;
}

export const COMPAT_PROVIDERS: Record<'deepseek' | 'minimax', CompatProvider> = {
  deepseek: {
    engine: 'deepseek',
    displayName: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', note: 'V4.1 Flash 1017 · 快 · 便宜 · 默认' },
      { id: 'deepseek-v4-pro', note: '更强推理' },
    ],
    keyEnv: 'DEEPSEEK_API_KEY',
    applyUrl: 'https://platform.deepseek.com',
    visionNative: true,
  },
  minimax: {
    engine: 'minimax',
    displayName: 'MiniMax',
    defaultBaseUrl: 'https://api.minimaxi.com/anthropic',
    defaultModel: 'MiniMax-M3',
    models: [
      { id: 'MiniMax-M3', note: '旗舰 · 原生看图 · 默认' },
      { id: 'MiniMax-M2.5', note: '上一代 · 更省' },
    ],
    keyEnv: 'MINIMAX_API_KEY',
    applyUrl: 'https://platform.minimaxi.com',
    visionNative: true,
  },
};

export function compatProviderFor(engine: string | undefined): CompatProvider | undefined {
  return engine === 'deepseek' || engine === 'minimax' ? COMPAT_PROVIDERS[engine] : undefined;
}

export const DEEPSEEK_DEFAULT_BASE_URL = COMPAT_PROVIDERS.deepseek.defaultBaseUrl;
export const DEEPSEEK_DEFAULT_MODEL = COMPAT_PROVIDERS.deepseek.defaultModel;
// `deepseek-flash` is the official id (now served by DeepSeek-V4.1-Flash-1017).
// The legacy v4-flash ids are retired upstream but still accepted — DeepSeek
// routes them to the current Flash — so existing configs keep validating.
export const DEEPSEEK_KNOWN_MODELS = [
  'deepseek-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
];

/**
 * Auth-related env vars to inject into the spawned Claude Code process for
 * this bot config. Injected AFTER the machine-level auth vars are filtered,
 * so per-bot credentials deterministically win over any host login /
 * apiKeyHelper / global ANTHROPIC_* env.
 *
 * - engine 'deepseek' → BASE_URL + BOTH key vars set to the DeepSeek key
 *   (setting only AUTH_TOKEN is not enough on hosts with a Claude login —
 *   the CLI may resolve auth from its own config first; observed live).
 * - engine 'claude' with an explicit bots.json apiKey → ANTHROPIC_API_KEY.
 * - otherwise → undefined (Claude Code resolves auth itself: OAuth login,
 *   env passthrough, apiKeyHelper …).
 */
export function resolveClaudeAuthEnv(config: BotConfigBase): Record<string, string> | undefined {
  const connection = config.claude.connection;
  if (connection && modelConnectionEngine(connection) === (config.engine || 'claude')) {
    // Pin routing and authentication per child, including when host settings
    // contain another gateway, OAuth token or provider mode.
    const isolated = {
      CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_VERTEX: '0', CLAUDE_CODE_USE_FOUNDRY: '0',
      CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '', CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: '',
      ANTHROPIC_MODEL: config.claude.model || '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: '', ANTHROPIC_DEFAULT_SONNET_MODEL: '', ANTHROPIC_DEFAULT_HAIKU_MODEL: '',
      ANTHROPIC_SMALL_FAST_MODEL: '',
    };
    if (connection === 'local') return {
      ...isolated, ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '',
    };
    if (!connection.apiKey) throw new Error(`Bot "${config.name}": 模型连接「${connection.name}」尚未填写 API Key`);
    return {
      ...isolated, ANTHROPIC_BASE_URL: connection.baseUrl,
      ANTHROPIC_AUTH_TOKEN: connection.apiKey, ANTHROPIC_API_KEY: connection.apiKey,
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
      // Any non-empty string (including "0") enables this flag. An empty
      // value explicitly turns it off for this connection's subprocess.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: connection.disableNonessentialTraffic ? '1' : '',
    };
  }
  const provider = compatProviderFor(config.engine);
  if (provider) {
    const block = provider.engine === 'minimax' ? config.minimax : config.deepseek;
    const key = block?.apiKey || process.env[provider.keyEnv];
    if (!key) {
      throw new Error(
        `Bot "${config.name}": engine is '${provider.engine}' but no API key configured — set bots.json ${provider.engine}.apiKey or env ${provider.keyEnv} (get one at ${provider.applyUrl})`,
      );
    }
    return {
      ANTHROPIC_BASE_URL: block?.baseUrl || provider.defaultBaseUrl,
      ANTHROPIC_AUTH_TOKEN: key,
      ANTHROPIC_API_KEY: key,
    };
  }
  if (config.claude.apiKey) {
    return { ANTHROPIC_API_KEY: config.claude.apiKey };
  }
  return undefined;
}

/** Pin this non-secret preference in CLI settings too, above user/project env.
 * Never copy the full authEnv into settings (SDK settings appear in argv).
 */
export function nonessentialTrafficSettings(env?: Readonly<Record<string, string | undefined>>): { env?: Record<string, string> } {
  const value = env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  return value === undefined ? {} : { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value } };
}

/**
 * Tools bots never use from Feishu, denied so their definitions stay out of
 * every turn's context:
 * - terminal-only built-ins (~8k tokens);
 * - the built-in `claude-artifacts` server (whole-server rule): it ships with
 *   Claude Code under a claude.ai login, ignores ENABLE_CLAUDEAI_MCP_SERVERS,
 *   and could publish client material to the owner's claude.ai.
 *   Denying it alone makes Claude Code fall back to the built-in `Artifact`
 *   tool family (Artifact ~28k chars, plus deferred ArtifactComments /
 *   ArtifactData) — observed live — so those are denied too.
 * AskUserQuestion stays: the bridge turns it into a Feishu card.
 */
export const BOT_DENIED_TOOLS = [
  'Workflow', 'SendFeedback', 'ReportFindings', 'ScheduleWakeup', 'ListAgents',
  'mcp__claude-artifacts', 'Artifact', 'ArtifactComments', 'ArtifactData'] as const;

/**
 * Settings layered onto every bot-spawned Claude Code process (SDK `settings`
 * or PTY `--settings`). Besides the per-connection traffic flag it turns off
 * the owner's claude.ai connectors (e.g. Claude Docs) that a local-login bot
 * would otherwise inherit — tools and instructions read every turn, never used.
 */
export function botSessionSettings(env?: Readonly<Record<string, string | undefined>>): {
  env: Record<string, string>;
  permissions: { deny: string[] };
} {
  return {
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ...nonessentialTrafficSettings(env).env },
    permissions: { deny: [...BOT_DENIED_TOOLS] },
  };
}
