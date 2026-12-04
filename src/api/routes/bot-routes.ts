import { botConnectionChoice, validateConnectionSelection } from '../../model-connections.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as http from 'node:http';
import { readBotsConfig, addBot, removeBot, updateBot, getBotEntry, addPeer, removePeer } from '../bots-config-writer.js';
import { installSkillsToWorkDir } from '../skills-installer.js';
import { resolveEngineName } from '../../engines/index.js';
import { defaultWorkDirFor, expandUserPath } from '../../config.js';
import { jsonResponse, parseJsonBody } from './helpers.js';
import { ensureLeadTeam, parseLeadTeamInput } from '../lead-team-admin.js';
import type { RouteContext } from './types.js';

export async function handleBotRoutes(
  ctx: RouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: string,
): Promise<boolean> {
  const { registry, logger, botsConfigPath, peerManager } = ctx;

  // GET /api/bots/:name/profile — detailed bot profile with stats
  if (method === 'GET' && /^\/api\/bots\/[^/]+\/profile$/.test(url)) {
    const botName = decodeURIComponent(url.split('/')[3]);
    const bot = registry.get(botName);
    if (!bot) {
      jsonResponse(res, 404, { error: `Bot not found: ${botName}` });
      return true;
    }
    const stats = bot.bridge.costTracker.getStats();
    const botStats = stats.byBot[botName];
    jsonResponse(res, 200, {
      name: bot.name, description: bot.config.description, specialties: bot.config.specialties,
      icon: bot.config.icon, platform: bot.platform,
      engine: resolveEngineName(bot.config),
      model: defaultModelForConfig(bot.config),
      workingDirectory: bot.config.claude.defaultWorkingDirectory,
      maxConcurrentTasks: bot.config.maxConcurrentTasks, budgetLimitDaily: bot.config.budgetLimitDaily,
      stats: botStats || { totalTasks: 0, completedTasks: 0, failedTasks: 0, totalCostUsd: 0 },
    });
    return true;
  }

  // GET /api/bots
  if (method === 'GET' && url === '/api/bots') {
    const localBots = registry.list();
    const peerBots = peerManager?.getPeerBots() ?? [];
    jsonResponse(res, 200, { bots: [...localBots, ...peerBots] });
    return true;
  }

  // GET /api/peers
  if (method === 'GET' && url === '/api/peers') {
    jsonResponse(res, 200, { peers: peerManager?.getPeerStatuses() ?? [] });
    return true;
  }

  // POST /api/peers — add a static peer at runtime (no restart)
  if (method === 'POST' && url === '/api/peers') {
    if (!peerManager) {
      jsonResponse(res, 400, { error: 'Peering is disabled (no PeerManager configured)' });
      return true;
    }
    const body = await parseJsonBody(req);
    const name = (body.name as string)?.trim();
    const peerUrl = (body.url as string)?.trim();
    const secret = (body.secret as string) || undefined;
    if (!name || !peerUrl) {
      jsonResponse(res, 400, { error: 'Missing required fields: name, url' });
      return true;
    }
    if (!/^https?:\/\//i.test(peerUrl)) {
      jsonResponse(res, 400, { error: 'url must start with http:// or https://' });
      return true;
    }

    peerManager.addPeer({ name, url: peerUrl, ...(secret ? { secret } : {}) });

    // Persist to bots.json so the peer survives a restart (best-effort).
    let persisted = false;
    if (botsConfigPath) {
      try {
        addPeer(botsConfigPath, { name, url: peerUrl, ...(secret ? { secret } : {}) });
        persisted = true;
      } catch (err: any) {
        logger.warn({ name, err: err?.message }, 'peer added in-memory but persisting to bots.json failed');
      }
    }
    logger.info({ name, url: peerUrl, persisted }, 'peer added at runtime');
    jsonResponse(res, 201, {
      name,
      url: peerUrl,
      persisted,
      message: persisted
        ? 'Peer added and persisted. Active immediately, no restart needed.'
        : 'Peer added (in-memory only — set BOTS_CONFIG to persist across restarts).',
    });
    return true;
  }

  // DELETE /api/peers/:name — remove a peer at runtime
  if (method === 'DELETE' && url.startsWith('/api/peers/')) {
    if (!peerManager) {
      jsonResponse(res, 400, { error: 'Peering is disabled (no PeerManager configured)' });
      return true;
    }
    const name = decodeURIComponent(url.slice('/api/peers/'.length));
    if (!name) {
      jsonResponse(res, 400, { error: 'Missing peer name' });
      return true;
    }
    const removed = peerManager.removePeer(name);
    let persistedRemoval = false;
    if (botsConfigPath) {
      try {
        persistedRemoval = removePeer(botsConfigPath, name);
      } catch (err: any) {
        logger.warn({ name, err: err?.message }, 'peer removed in-memory but updating bots.json failed');
      }
    }
    if (!removed && !persistedRemoval) {
      jsonResponse(res, 404, { error: `Peer not found: ${name}` });
      return true;
    }
    logger.info({ name, persistedRemoval }, 'peer removed at runtime');
    jsonResponse(res, 200, { name, removed: true });
    return true;
  }

  // POST /api/bots — create a new bot
  if (method === 'POST' && url === '/api/bots') {
    if (!botsConfigPath) {
      jsonResponse(res, 400, { error: 'Bot CRUD requires BOTS_CONFIG to be set' });
      return true;
    }
    const body = await parseJsonBody(req);
    if ('modelConnection' in body) {
      try { validateConnectionSelection(body.modelConnection, readBotsConfig(botsConfigPath)); }
      catch { jsonResponse(res, 400, { error: '请选择有效的模型连接' }); return true; }
    }
    const platform = (body.platform as string) || 'feishu';
    const name = body.name as string;

    if (!name) {
      jsonResponse(res, 400, { error: 'Missing required field: name' });
      return true;
    }
    const leadInput = parseLeadTeamInput(body, name);
    if (leadInput.kind === 'error') {
      jsonResponse(res, 400, { error: leadInput.error });
      return true;
    }
    if (leadInput.kind === 'enable' && !ctx.agentTeamStore) {
      jsonResponse(res, 503, { error: '团队库不可用，无法开启指挥模式' });
      return true;
    }
    if (platform !== 'feishu') {
      jsonResponse(res, 400, { error: 'platform must be "feishu"' });
      return true;
    }

    const appId = body.feishuAppId as string;
    const appSecret = body.feishuAppSecret as string;
    // Working directory defaults to <projects root>/<name> (LUCKAGENT_PROJECTS_DIR,
    // default ~/projects) — the create form no longer asks for it (edit mode
    // can still relocate explicitly).
    const workDirInput = (body.defaultWorkingDirectory as string) || defaultWorkDirFor(name);
    if (!appId || !appSecret) {
      jsonResponse(res, 400, { error: 'Feishu bot requires: feishuAppId, feishuAppSecret' });
      return true;
    }
    // Chat attachments should land inside the workdir by convention
    // (<workDir>/inputs) — write it explicitly so bots.json is self-documenting.
    const workDirExpanded = expandUserPath(workDirInput);
    const downloadsDir = (typeof body.downloadsDir === 'string' && body.downloadsDir.trim())
      ? expandUserPath((body.downloadsDir as string).trim())
      : path.join(workDirExpanded, 'inputs');

    const entry: Record<string, unknown> = {
      ...(body.modelConnection ? { modelConnection: body.modelConnection } : {}),
      name, ...(body.description ? { description: body.description } : {}),
      ...(body.engine ? { engine: body.engine } : {}),
      ...(body.deepseek ? { deepseek: body.deepseek } : {}),
      ...(body.minimax ? { minimax: body.minimax } : {}),
      feishuAppId: appId, feishuAppSecret: appSecret, defaultWorkingDirectory: workDirInput,
      downloadsDir,
      ...(body.maxTurns ? { maxTurns: body.maxTurns } : {}),
      ...(body.maxBudgetUsd ? { maxBudgetUsd: body.maxBudgetUsd } : {}),
      ...(body.model ? { model: body.model } : {}),
      ...(body.groupOnly !== undefined ? { groupOnly: body.groupOnly } : {}),
      ...(body.groupOnlyAllowUsers ? { groupOnlyAllowUsers: body.groupOnlyAllowUsers } : {}),
      ...(body.groupNoMention !== undefined ? { groupNoMention: body.groupNoMention } : {}),
      ...(body.privateRequireMention !== undefined ? { privateRequireMention: body.privateRequireMention } : {}),
      ...(body.budgetLimitDaily ? { budgetLimitDaily: body.budgetLimitDaily } : {}),
      ...(body.maxConcurrentTasks ? { maxConcurrentTasks: body.maxConcurrentTasks } : {}),
      ...(body.ttsVoice ? { ttsVoice: body.ttsVoice } : {}),
      ...(leadInput.kind === 'enable' ? { leadTeam: leadInput.value } : {}),
    };

    try {
      const workDir = workDirExpanded;
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(downloadsDir, { recursive: true });
      // Scaffold the FULL documented layout from PROJECTS-CLAUDE.md so the
      // workspace is self-explanatory from day one:
      //   inputs/  — incoming chat attachments (created above as downloadsDir)
      //   work/    — scripts, drafts, intermediates (safe to clean)
      //   outputs/ — kept copies of final deliverables (NOT auto-sent)
      fs.mkdirSync(path.join(workDir, 'work'), { recursive: true });
      fs.mkdirSync(path.join(workDir, 'outputs'), { recursive: true });

      addBot(botsConfigPath, 'feishu', entry as any);
      logger.info({ name, platform }, 'Bot added to config');
      const createdTeam = leadInput.kind === 'enable' && ensureLeadTeam(ctx.agentTeamStore!, leadInput.value.team, name)
        ? leadInput.value.team
        : undefined;
      if (createdTeam) logger.info({ name, team: createdTeam }, 'Lead team created for bot');

      let skillsWarning: string | undefined;
      if (body.installSkills) {
        try {
        await installSkillsToWorkDir(workDir, logger, {
          platform: 'feishu',
          feishuAppId: appId,
          feishuAppSecret: appSecret,
          botName: name,
        });
        } catch (err: any) {
          // Best-effort: the bot entry is already valid — a skill-copy hiccup
          // must not fail creation and strand a half-created bots.json entry
          // (retrying would then 409). Surface it as a warning instead.
          logger.warn({ err: err?.message, name }, 'Bot created but skill install failed');
          skillsWarning = `技能安装未完成（${err?.message || err}）——bot 已创建可用；修复后可重跑 luckagent update 补装`;
        }
      }

      jsonResponse(res, 201, {
        name, platform, workingDirectory: workDir,
        requiresRestart: true,
        message: 'Bot added. Restart the bridge to activate it.',
        ...(skillsWarning ? { skillsWarning } : {}),
        ...(createdTeam ? { createdTeam } : {}),
      });
    } catch (err: any) {
      if (err.message?.includes('already exists')) {
        jsonResponse(res, 409, { error: err.message });
      } else {
        throw err;
      }
    }
    return true;
  }

  // PUT /api/bots/:name — update an existing bot
  if (method === 'PUT' && url.startsWith('/api/bots/')) {
    const name = decodeURIComponent(url.slice('/api/bots/'.length));
    if (!name) {
      jsonResponse(res, 400, { error: 'Missing bot name' });
      return true;
    }
    if (!botsConfigPath) {
      jsonResponse(res, 400, { error: 'Bot CRUD requires BOTS_CONFIG to be set' });
      return true;
    }
    const body = await parseJsonBody(req);
    if ('modelConnection' in body) {
      try { validateConnectionSelection(body.modelConnection, readBotsConfig(botsConfigPath)); }
      catch { jsonResponse(res, 400, { error: '请选择有效的模型连接' }); return true; }
    }
    // Strip any masked secret values so an echoed-back mask can never be
    // written into bots.json (updateBot treats ''/null as "delete this key",
    // so an unchanged secret must simply be absent from the payload).
    stripMaskedSecrets(body);
    const leadInput = parseLeadTeamInput(body, name);
    if (leadInput.kind === 'error') {
      jsonResponse(res, 400, { error: leadInput.error });
      return true;
    }
    if (leadInput.kind === 'enable') {
      if (!ctx.agentTeamStore) {
        jsonResponse(res, 503, { error: '团队库不可用，无法开启指挥模式' });
        return true;
      }
      body.leadTeam = leadInput.value;
    } else if (leadInput.kind === 'disable') {
      body.leadTeam = '';
    }
    const updated = updateBot(botsConfigPath, name, body);
    if (!updated) {
      jsonResponse(res, 404, { error: `Bot not found: ${name}` });
      return true;
    }
    const createdTeam = leadInput.kind === 'enable' && ensureLeadTeam(ctx.agentTeamStore!, leadInput.value.team, name)
      ? leadInput.value.team
      : undefined;
    if (createdTeam) logger.info({ name, team: createdTeam }, 'Lead team created for bot');
    logger.info({ name, updates: Object.keys(body) }, 'Bot config updated');
    jsonResponse(res, 200, {
      name, updated: true, requiresRestart: true, message: 'Saved. Restart the bridge to apply.',
      ...(createdTeam ? { createdTeam } : {}),
    });
    return true;
  }

  // GET /api/bots/:name
  if (method === 'GET' && url.startsWith('/api/bots/')) {
    const name = decodeURIComponent(url.slice('/api/bots/'.length));
    if (!name) {
      jsonResponse(res, 400, { error: 'Missing bot name' });
      return true;
    }

    const running = registry.get(name);
    const runningInfo = running
      ? { running: true, workingDirectory: running.config.claude.defaultWorkingDirectory }
      : { running: false };

    if (botsConfigPath) {
      const found = getBotEntry(botsConfigPath, name);
      if (found) {
        jsonResponse(res, 200, { name, platform: found.platform, ...runningInfo, connectionChoice: botConnectionChoice(found.entry), config: redactBotEntry(found.entry as unknown as Record<string, unknown>) });
        return true;
      }
    }

    if (running) {
      jsonResponse(res, 200, { name, platform: running.platform, ...runningInfo });
      return true;
    }

    jsonResponse(res, 404, { error: `Bot not found: ${name}` });
    return true;
  }

  // DELETE /api/bots/:name
  if (method === 'DELETE' && url.startsWith('/api/bots/')) {
    const name = decodeURIComponent(url.slice('/api/bots/'.length));
    if (!name) {
      jsonResponse(res, 400, { error: 'Missing bot name' });
      return true;
    }
    if (!botsConfigPath) {
      jsonResponse(res, 400, { error: 'Bot CRUD requires BOTS_CONFIG to be set' });
      return true;
    }

    const removed = removeBot(botsConfigPath, name);
    if (!removed) {
      jsonResponse(res, 404, { error: `Bot not found: ${name}` });
      return true;
    }
    registry.deregister(name);
    logger.info({ name }, 'Bot removed from config');
    jsonResponse(res, 200, { name, removed: true, requiresRestart: true, message: 'Bot removed. Restart the bridge to apply.' });
    return true;
  }

  return false;
}

/** Secret-bearing keys in a bots.json entry (top-level and nested engine blocks). */
const SECRET_KEYS = ['feishuAppSecret', 'apiKey'];
const MASK_PREFIX = '••••';

/** Mask a secret to a "set + tail" hint; never return the full value. */
function maskSecret(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return `${MASK_PREFIX}${value.slice(-4)}`;
}

/** Deep-copy a bots.json entry with every secret field replaced by a mask. */
export function redactBotEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (SECRET_KEYS.includes(k)) {
      const masked = maskSecret(v);
      if (masked !== undefined) out[k] = masked;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactBotEntry(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Remove masked secret values from an inbound update payload (recursively).
 * A field whose value still carries the mask prefix means "unchanged" — it
 * must not reach updateBot, whose ''/null semantics would delete or corrupt
 * the stored secret.
 */
export function stripMaskedSecrets(body: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === 'string' && v.startsWith(MASK_PREFIX)) {
      delete body[k];
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      stripMaskedSecrets(v as Record<string, unknown>);
    }
  }
}

function defaultModelForConfig(config: import('../../config.js').BotConfigBase): string | undefined {
  switch (resolveEngineName(config)) {
    case 'claude':
      return config.claude.model;
    case 'deepseek':
      return config.deepseek?.model || 'deepseek-flash';
    case 'minimax':
      return config.minimax?.model || 'MiniMax-M3';
  }
}
