export interface BotOverview {
  connectionName?: string;
  name: string;
  engine: string;
  /** Effective default model; null on claude = follow the subscription plan. */
  model?: string | null;
  workDir: string | null;
  running: boolean;
  executors: { total: number; active: number };
  today: { tasks: number; failed: number; costUsd: number };
  sinceStart: { totalTasks: number; totalCostUsd: number };
  lastActivityAt: number | null;
}

export interface RestartStatus {
  bootId: string;
  configDirty: boolean;
  pendingChanges: string[];
  configErrors: string[];
  activeTasks: number;
  queuedTasks: number;
  busyBots: Array<{ name: string; active: number; queued: number }>;
  onlineBots: number;
  restarting: boolean;
  restartCancelled: boolean;
}

export interface Overview {
  bridge: { version: string; uptime: number; memory: { rssMb: number; heapUsedMb: number } };
  core: { up: boolean; uptime?: number; version?: string };
  bots: BotOverview[];
  configDirty: boolean;
  pm2StartupConfigured?: boolean;
  configError?: string | null;
  schedule: {
    oneTime: number;
    recurring: number;
    upcoming: Array<{ id: string; botName: string; label: string | null; nextExecuteAt: string }>;
  };
  today: { tasks: number; failed: number; costUsd: number };
  recentFailures: Array<{ botName: string; chatId: string; errorMessage: string | null; timestamp: number }>;
}

export interface BotEntry {
  modelConnection?: string;
  name: string;
  description?: string;
  engine?: 'claude' | 'deepseek' | 'minimax';
  feishuAppId?: string;
  feishuAppSecret?: string;
  defaultWorkingDirectory?: string;
  downloadsDir?: string;
  outputsBaseDir?: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  maxConcurrentTasks?: number;
  budgetLimitDaily?: number;
  groupOnly?: boolean;
  groupOnlyAllowUsers?: string[];
  groupNoMention?: boolean;
  privateRequireMention?: boolean;
  ttsVoice?: string;
  deepseek?: { apiKey?: string; model?: string; baseUrl?: string };
  minimax?: { apiKey?: string; model?: string; baseUrl?: string };
  /** Lead mode: this bot leads an Agent Team. A bare string is shorthand for `{ team }`. */
  leadTeam?: string | { team: string; rolloverAtTokens?: number };
  [key: string]: unknown;
}

export interface ScheduleTask {
  id: string;
  type: 'one-time' | 'recurring';
  botName: string;
  chatId: string;
  prompt: string;
  executeAt?: string;
  cronExpr?: string;
  timezone?: string;
  nextExecuteAt?: string;
  lastExecutedAt?: string | null;
  label?: string;
  status: string;
  createdAt: string;
}

export interface Pm2Proc {
  name: string;
  pid: number | null;
  status: string;
  restarts: number;
  uptimeMs: number | null;
  memoryMb: number | null;
  cpu: number | null;
}

export interface EffectiveConfig {
  ports: { apiPort: number; apiHost: string; coreUrl: string };
  paths: Record<string, string | null>;
  engineDefaults: Record<string, string | null>;
  credentials: Record<string, { set: boolean; tail?: string; pending?: boolean; botLevel?: number }>;
  claudeAuth?: {
    source: 'cli';
    checkedAt: string;
    cliInstalled: boolean;
    loggedIn?: boolean;
    authMethod?: string;
    apiProvider?: string;
    subscriptionType?: string;
    email?: string;
    error?: string;
  };
  imageGen?: {
    codexAuthError?: string;
    configured: string | null;
    provider: 'codex' | 'seedream' | null;
    codexInstalled: boolean;
    codexLoggedIn: boolean;
    hasArkApiKey: boolean;
  };
}

export interface DefaultValue {
  live: string;
  disk: string;
  lockedByProcessEnv: boolean;
}

export interface ConfigDefaults {
  values: Record<
    | 'LUCKAGENT_ENGINE'
    | 'CLAUDE_MODEL'
    | 'DEEPSEEK_MODEL'
    | 'MINIMAX_MODEL'
    | 'IMAGE_GEN_PROVIDER'
    | 'ARK_API_KEY'
    | 'TOS_ACCESS_KEY'
    | 'TOS_SECRET_KEY'
    | 'TOS_BUCKET'
    | 'TOS_REGION',
    DefaultValue
  >;
  options: {
    deepseek: { defaultModel: string; models: Array<{ id: string; note: string }> };
    minimax: { defaultModel: string; models: Array<{ id: string; note: string }> };
  };
  anthropicModel: string | null;
  imageGen: NonNullable<EffectiveConfig['imageGen']>;
  videoGen: {
    hasArkApiKey: boolean;
    tosConfigured: boolean;
    tos: { accessKey: boolean; secretKey: boolean; bucket: boolean };
  };
}

export interface CodexProbe {
  error?: string;
  installed: boolean;
  loggedIn: boolean;
  version: string | null;
  detail: string;
}

export type ConnectionProvider = 'lmuai' | 'anthropic' | 'deepseek' | 'minimax' | 'custom';
export interface ModelConnectionInfo {
  displayProvider?: ConnectionProvider;
  runningBots?: string[] | null;
  provider?: ConnectionProvider;
  disableNonessentialTraffic?: boolean;
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  affectedBots: string[];
}
export interface ModelConnectionsResponse {
  configDirty?: boolean;
  revision?: number;
  runtimeSummary?: Array<{ name: string; count: number }>;
  claudeAuth?: EffectiveConfig['claudeAuth'];
  localLoginUsage?: { configuredBots: string[]; runningBots: string[] | null; inheritedLoginBots: string[] | null; legacyClaudeBots: string[] | null };
  presets: Array<{ provider: ConnectionProvider; name: string; baseUrl: string; model: string }>;
  legacyDefaultEngine: string;
  legacyBots: string[];
  legacyConnections: Array<{ source: string; provider: ConnectionProvider; name: string; baseUrl: string; model: string; hasApiKey: boolean; importedId?: string }>;

  defaultConnection: string;
  connections: ModelConnectionInfo[];
  inheritedBots: string[];
}
