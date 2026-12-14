/**
 * PTY backend — hook bridge.
 *
 * In SDK mode, hooks are JS callbacks invoked in-process. In PTY mode the
 * spawned `claude` runs hooks as shell `command`s defined in --settings json.
 * This bridge:
 *   1. Generates a settings.json with command hooks pointing at small shell
 *      snippets that write sentinel/event files.
 *   2. Watches for the files of the Stop and StopFailure hooks to fire
 *      `onTurnComplete`, once per event.
 *   3. Tails the team-event file to fire `onTeamEvent`.
 *
 * NOTE: PreToolUse(AskUserQuestion) interactive answering is OUT OF SCOPE for
 * phase 1 — the bridge does not intercept or respond to AskUserQuestion hooks.
 * // phase 2: wire PreToolUse(AskUserQuestion) hook that writes the question
 * // payload to a file, then blocks until an answer file appears. The bridge
 * // would watch for the question file and invoke a callback to get the answer.
 */

import {
  mkdirSync, writeFileSync, rmSync, existsSync, watch,
  openSync, readSync, readFileSync, statSync, closeSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { FSWatcher } from 'node:fs';
import type { PtyHookBridge, TurnFailure } from './contract.js';
import { buildGuardHookScript, defaultDenialLogPath } from '../../../utils/memory-export-guard.js';

const TURN_END_FILE = /^stop(-failure)?-\d+\.json$/;

export interface HookBridgeOptions {
  /**
   * Include TaskCreated/TaskCompleted/TeammateIdle command hooks in the
   * generated settings.json. Default: false.
   *
   * These hook events are REJECTED by the current claude CLI settings
   * validator — including them causes a validation dialog that blocks the
   * TUI from starting. Kept behind this flag for phase 2 when the CLI
   * schema is updated or we find a workaround. The SDK path still receives
   * team events via JS callbacks; PTY team-event observation is deferred.
   */
  teamEvents?: boolean;
}

/**
 * Create a new PtyHookBridge instance. Each instance owns a temp directory
 * for its sentinel/event files and generated settings.json.
 */
export function createHookBridge(options?: HookBridgeOptions): PtyHookBridge {
  const enableTeamEvents = options?.teamEvents === true;

  const bridgeId = randomUUID().slice(0, 8);
  const bridgeDir = join(tmpdir(), `luckagent-pty-${bridgeId}`);
  mkdirSync(bridgeDir, { recursive: true });

  const teamEventPath = join(bridgeDir, 'team-events.jsonl');
  const settingsPath = join(bridgeDir, 'settings.json');
  const guardScriptPath = join(bridgeDir, 'memory-guard.cjs'); // [design-note U]

  let turnCb: ((failure?: TurnFailure, at?: number) => void) | null = null;
  let teamCb: ((event: { kind: string; payload: unknown }) => void) | null = null;

  let sentinelWatcher: FSWatcher | null = null;
  let teamEventInterval: ReturnType<typeof setInterval> | null = null;
  let teamEventOffset = 0;
  let disposed = false;

  // ── writeSettings ────────────────────────────────────────────────────────

  async function writeSettings(overrides?: { apiKeyHelper?: string; env?: Record<string, string>; permissions?: { deny?: string[] } }): Promise<string> {
    // Claude pipes the hook JSON on stdin. One file per event, renamed into
    // place and deleted once read: macOS may report one write twice, and in an
    // outage the main turn and its subagents fail together, so every payload
    // must be read exactly once and whole.
    const turnEndCommand = (name: string) =>
      `cat > ${bridgeDir}/${name}-$$.tmp && mv -f ${bridgeDir}/${name}-$$.tmp ${bridgeDir}/${name}-$$.json`;
    const stopCommand = turnEndCommand('stop');
    // Fires INSTEAD of Stop when an API error ends the turn (claude gave up
    // retrying, bad key, usage limit …).
    const stopFailureCommand = turnEndCommand('stop-failure');

    // [design-note U] 记忆库出站闸门：PTY 后端的 claude 只认 --settings 里的 command 钩子，
    // 把与进程内同源的分类逻辑生成为独立脚本，Bash 调用前逐条判定，命中即 deny。
    // 用 process.execPath 的绝对路径，不依赖 claude 子进程的 PATH。
    writeFileSync(guardScriptPath, buildGuardHookScript({ denialLogPath: defaultDenialLogPath() }), { encoding: 'utf8', mode: 0o700 });
    const guardCommand = `"${process.execPath}" "${guardScriptPath}"`;

    const hooks: Record<string, unknown> = {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: guardCommand }],
        },
      ],
      Stop: [
        {
          hooks: [{ type: 'command', command: stopCommand }],
        },
      ],
      StopFailure: [
        {
          hooks: [{ type: 'command', command: stopFailureCommand }],
        },
      ],
    };

    // phase 2: team-event hooks are rejected by the current claude CLI
    // settings validator. Only include them when explicitly opted in.
    if (enableTeamEvents) {
      const taskCreatedCommand = `{ printf '{"kind":"TaskCreated","payload":'; cat; printf '}\\n'; } >> ${teamEventPath}`;
      const taskCompletedCommand = `{ printf '{"kind":"TaskCompleted","payload":'; cat; printf '}\\n'; } >> ${teamEventPath}`;
      const teammateIdleCommand = `{ printf '{"kind":"TeammateIdle","payload":'; cat; printf '}\\n'; } >> ${teamEventPath}`;

      hooks.TaskCreated = [
        { hooks: [{ type: 'command', command: taskCreatedCommand }] },
      ];
      hooks.TaskCompleted = [
        { hooks: [{ type: 'command', command: taskCompletedCommand }] },
      ];
      hooks.TeammateIdle = [
        { hooks: [{ type: 'command', command: teammateIdleCommand }] },
      ];
    }

    // Bypass-disclaimer consent. Since the bypass→settings migration, claude
    // no longer reads `bypassPermissionsModeAccepted` from ~/.claude.json; it
    // checks `skipDangerousModePermissionPrompt` in user/local/flag/policy
    // settings. --settings is flagSettings, so declaring it here suppresses the
    // "WARNING: Bypass Permissions mode" dialog for luckagent-spawned claude
    // only — the user's own ~/.claude/settings.json is left untouched.
    const settings = { skipDangerousModePermissionPrompt: true, hooks, ...overrides };

    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    return settingsPath;
  }

  // ── onTurnComplete ───────────────────────────────────────────────────────

  function onTurnComplete(cb: (failure?: TurnFailure, at?: number) => void): void {
    turnCb = cb;
    startSentinelWatcher();
  }

  function startSentinelWatcher(): void {
    if (sentinelWatcher || disposed) return;

    sentinelWatcher = watch(bridgeDir, (_eventType, filename) => {
      const kind = filename ? TURN_END_FILE.exec(filename) : null;
      if (kind) handleTurnEnd(join(bridgeDir, kind[0]), Boolean(kind[1]));
    });

    sentinelWatcher.on('error', () => {
      // Silently ignore watch errors (e.g. dir removed).
    });
  }

  function handleTurnEnd(file: string, failed: boolean): void {
    if (disposed) return;
    let raw: string;
    let at: number;
    try {
      at = statSync(file).mtimeMs; // when claude ran the hook; mv keeps it
      raw = readFileSync(file, 'utf8');
      rmSync(file, { force: true });
    } catch {
      return; // a second watch event for a file we already took
    }
    if (!failed) {
      turnCb?.(undefined, at);
      return;
    }
    let payload: Record<string, unknown> = {};
    try {
      payload = (JSON.parse(raw) ?? {}) as Record<string, unknown>;
    } catch {
      // Unreadable payload: better to end the turn than to leave it hanging.
    }
    // A subagent's failure. The main turn goes on (claude hands it the error).
    if (payload.agent_id) return;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    turnCb?.({ message: str(payload.last_assistant_message), error: str(payload.error) }, at);
  }

  // ── onTeamEvent ──────────────────────────────────────────────────────────

  function onTeamEvent(
    cb: (event: { kind: string; payload: unknown }) => void,
  ): void {
    teamCb = cb;
    startTeamEventTailer();
  }

  function startTeamEventTailer(): void {
    if (teamEventInterval || disposed) return;

    // Poll the team-events JSONL file for new lines (reuse the same
    // byte-offset approach as jsonl-scanner, but simpler inline version).
    teamEventInterval = setInterval(() => {
      if (disposed || !teamCb) return;
      if (!existsSync(teamEventPath)) return;

      let size: number;
      try {
        size = statSync(teamEventPath).size;
      } catch {
        return;
      }
      if (size <= teamEventOffset) return;

      const bytesToRead = size - teamEventOffset;
      const buf = Buffer.alloc(bytesToRead);
      let fd: number | undefined;
      try {
        fd = openSync(teamEventPath, 'r');
        readSync(fd, buf, 0, bytesToRead, teamEventOffset);
      } catch {
        return;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      teamEventOffset = size;

      const lines = buf.toString('utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const evt = JSON.parse(trimmed) as { kind: string; payload: unknown };
          if (evt.kind && teamCb) {
            teamCb(evt);
          }
        } catch {
          // Malformed line — skip.
        }
      }
    }, 200);
  }

  // ── dispose ──────────────────────────────────────────────────────────────

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;

    if (sentinelWatcher) {
      sentinelWatcher.close();
      sentinelWatcher = null;
    }
    if (teamEventInterval) {
      clearInterval(teamEventInterval);
      teamEventInterval = null;
    }

    // Clean up temp directory.
    try {
      rmSync(bridgeDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  return {
    writeSettings,
    onTurnComplete,
    onTeamEvent,
    dispose,
  };
}
