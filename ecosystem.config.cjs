const path = require('path');
const os = require('os');

// install.sh 建的 Python venv（python-pptx / openpyxl / Pillow …）。前置到 PATH，
// bridge 派生的 bot 会话里 `python3` 就解析到它，而不是系统自带的 Python。
const venvBin = path.join(os.homedir(), '.luckagent', 'venv', 'bin');
const PATH = [venvBin, process.env.PATH || ''].filter(Boolean).join(path.delimiter);

// 全局时区：LUCKAGENT_TIMEZONE > SCHEDULE_TIMEZONE > Asia/Shanghai（见 .env）。
// 本机可能在别的时区（如美国服务器），两个进程都钉到同一时区，bot 子进程随之继承。
function readDotenv(file) {
  try { return require('dotenv').parse(require('fs').readFileSync(file)); } catch { return {}; }
}
const dotenvVals = readDotenv(path.join(__dirname, '.env'));
// 与 src/utils/timezone.ts 的 normalizeTimezone 同规则：只认 IANA 名。"+08:00" 这类偏移
// Intl 认、但写进 TZ 会按 POSIX 反号解析成 UTC-8；"GMT+8" 同理。非法值回退 Asia/Shanghai，
// 免得 bot 子进程（shell / python / date）继承一个反号的 TZ。
function normalizeTimezone(tz) {
  const raw = typeof tz === 'string' ? tz.trim() : '';
  if (!raw || /^[+-]/.test(raw)) return null;
  let resolved;
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (/^[+-]/.test(resolved)) return null;
  return resolved.toLowerCase() === raw.toLowerCase() ? resolved : raw;
}
function resolveAppTz() {
  const pick = (k) => (process.env[k] || dotenvVals[k] || '').trim();
  for (const key of ['LUCKAGENT_TIMEZONE', 'SCHEDULE_TIMEZONE']) {
    const raw = pick(key);
    if (!raw) continue;
    const tz = normalizeTimezone(raw);
    if (tz) return tz;
    console.warn(`[luckagent] invalid timezone ${key}=${raw}, falling back to Asia/Shanghai (use an IANA name, not GMT+8 / +08:00)`);
    return 'Asia/Shanghai';
  }
  return 'Asia/Shanghai';
}
const APP_TZ = resolveAppTz();

module.exports = {
  apps: [
    {
      name: 'luckagent-bridge',
      script: 'src/index.ts',
      // Use `node --import tsx` instead of the tsx wrapper script.
      // The wrapper in node_modules/.bin/tsx is a POSIX shell script with no
      // .cmd shim, so PM2's child_process.spawn can't exec it on Windows
      // (EINVAL). `node --import tsx` is tsx 4.x's documented cross-platform
      // entrypoint and works identically on Linux/macOS/Windows.
      interpreter: 'node',
      interpreter_args: '--import tsx',
      cwd: __dirname,

      // Watch disabled — use `luckagent restart` to apply code changes manually
      watch: false,

      // Auto-restart on crash
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 3000,

      // Logs
      error_file: path.join(__dirname, 'logs', 'error.log'),
      out_file: path.join(__dirname, 'logs', 'out.log'),
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',

      // Environment
      env: {
        NODE_ENV: 'production',
        PATH,
        CLAUDE_MAX_TURNS: '',  // unlimited turns (override any inherited shell env)
        TZ: APP_TZ,
        LUCKAGENT_TIMEZONE: APP_TZ,
      },
    },
    {
      name: 'luckagent-core',
      script: 'packages/server/dist/index.js',
      interpreter: 'node',
      cwd: __dirname,

      watch: false,
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 3000,

      error_file: path.join(__dirname, 'logs', 'core-error.log'),
      out_file: path.join(__dirname, 'logs', 'core-out.log'),
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',

      env: {
        NODE_ENV: 'production',
        // Loopback-only by default; the port matches the CLI/bridge default.
        LUCKAGENT_CORE_HOST: '127.0.0.1',
        LUCKAGENT_CORE_PORT: '9200',
        TZ: APP_TZ,
        LUCKAGENT_TIMEZONE: APP_TZ,
      },
    },
  ],
};
