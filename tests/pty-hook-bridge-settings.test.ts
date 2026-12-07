import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { BOT_DENIED_TOOLS, botSessionSettings, nonessentialTrafficSettings } from '../src/engines/claude/auth-env.js';
import { createHookBridge } from '../src/engines/claude/pty/hook-bridge.js';

describe('PTY hook bridge — generated --settings', () => {
  it.each(['1', ''])('writes traffic preference %j while preserving hooks', async value => {
    const bridge = createHookBridge();
    try {
      const settings = JSON.parse(readFileSync(await bridge.writeSettings(nonessentialTrafficSettings({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value, ANTHROPIC_AUTH_TOKEN: 'secret-key' })), 'utf8'));
      expect(settings.env).toEqual({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: value });
      expect(settings.hooks?.Stop).toBeDefined();
      expect(JSON.stringify(settings)).not.toContain('secret-key');
    } finally { await bridge.dispose(); }
  });
  it('turns off claude.ai connectors and denies terminal-only tools for bots', async () => {
    const bridge = createHookBridge();
    try {
      const settings = JSON.parse(readFileSync(await bridge.writeSettings(botSessionSettings({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })), 'utf8'));
      expect(settings.env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
      expect(settings.permissions.deny).toEqual([...BOT_DENIED_TOOLS]);
      expect(settings.permissions.deny).not.toContain('AskUserQuestion');
      expect(settings.hooks?.Stop).toBeDefined();
    } finally { await bridge.dispose(); }
  });
  it('leaves the traffic flag unset when the connection does not choose one', () => {
    expect(botSessionSettings(undefined).env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  });
  it('declares bypass-disclaimer consent alongside the Stop hook', async () => {
    const bridge = createHookBridge();
    try {
      const settings = JSON.parse(readFileSync(await bridge.writeSettings({ apiKeyHelper: '' }), 'utf8'));
      // claude ≥2.1.29x ignores ~/.claude.json's bypassPermissionsModeAccepted;
      // without this the "Bypass Permissions mode" dialog (default "No, exit")
      // blocks every fresh machine. flagSettings scope = luckagent's claude only.
      expect(settings.skipDangerousModePermissionPrompt).toBe(true);
      expect(settings.hooks?.Stop).toBeDefined();
      expect(settings.apiKeyHelper).toBe('');
    } finally {
      await bridge.dispose();
    }
  });
});
