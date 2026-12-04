import { describe, it, expect } from 'vitest';
import { buildPtyChildEnv } from '../src/engines/claude/pty/pty-session.js';

/**
 * The PTY child must not inherit markers of an enclosing Claude Code session:
 * when pm2 was started from inside Claude Code, the bridge env carries that
 * session's id / child-session flags, and the spawned `claude` then runs as a
 * child of a dead session and writes no transcript → empty replies.
 */
describe('buildPtyChildEnv', () => {
  const parentEnv = {
    PATH: '/usr/bin',
    HOME: '/Users/x',
    ANTHROPIC_BASE_URL: 'https://proxy.example',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: '556c8ae7-7aa1-4aa6-9af4-c5d191cdf6f7',
    CLAUDE_CODE_SESSION_ATTENDED: '1',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_CHILD_NOTES_DIR: '/tmp/x/started',
    CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock',
    CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
    CLAUDE_CODE_EXECPATH: '/Users/x/.local/share/claude/versions/2.1.334',
    CLAUDE_PID: '3146',
  };

  it('strips parent-session markers and keeps everything else', () => {
    const env = buildPtyChildEnv(parentEnv);
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/x',
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });

  it('applies caller overrides (auth env) on top, still without markers', () => {
    const env = buildPtyChildEnv(parentEnv, {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_SESSION_ID: 'should-not-pass',
      UNSET: undefined,
    });
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(env).not.toHaveProperty('CLAUDE_CODE_SESSION_ID');
    expect(env).not.toHaveProperty('UNSET');
  });
});
