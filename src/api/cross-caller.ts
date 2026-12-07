import type * as http from 'node:http';
import type { Logger } from '../utils/logger.js';

/**
 * Identity of a request that did NOT present the local API secret but was
 * accepted on a cross-verify route because luckagent-core `/api/whoami`
 * vouched for its Bearer. Such a caller is only as trusted as its core
 * credential: it may reach a local bot only if core would show it that bot
 * (the same visibility rule as `GET /api/agents` and inbox enqueue).
 */
export interface CrossCaller {
  credentialId: string;
  ownerName: string;
  botName: string;
  role: string;
  /** The caller's own `Authorization` header, re-used to ask core what it may see. */
  authHeader: string;
}

const WHOAMI_VERIFY_TIMEOUT_MS = 5_000;
const AGENTS_LOOKUP_TIMEOUT_MS = 5_000;

const callers = new WeakMap<http.IncomingMessage, CrossCaller>();

export function setCrossCaller(req: http.IncomingMessage, caller: CrossCaller): void {
  callers.set(req, caller);
}

/** Undefined when the request authenticated with the local secret (fully trusted). */
export function getCrossCaller(req: http.IncomingMessage): CrossCaller | undefined {
  return callers.get(req);
}

export function luckagentCoreBaseUrl(): string | undefined {
  const candidates = [process.env.LUCKAGENT_CORE_AGENT_BUS_URL, process.env.LUCKAGENT_CORE_URL];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed) return trimmed.replace(/\/+$/, '');
  }
  return undefined;
}

/**
 * Verify a Bearer header against luckagent-core `GET /api/whoami`. Returns the
 * caller's identity only on HTTP 200 with a credential id. Fails closed on any
 * error (network, non-200, timeout, malformed body).
 */
export async function verifyBearerViaLuckagentCore(
  authHeader: string,
  logger: Logger,
): Promise<CrossCaller | null> {
  const base = luckagentCoreBaseUrl();
  if (!base) {
    logger.warn(
      'cross-bridge talk attempted but LUCKAGENT_CORE_AGENT_BUS_URL/LUCKAGENT_CORE_URL is unset — cannot verify',
    );
    return null;
  }
  try {
    const resp = await fetch(`${base}/api/whoami`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(WHOAMI_VERIFY_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const body = (await resp.json()) as Record<string, unknown>;
    const credentialId = typeof body.credentialId === 'string' ? body.credentialId : '';
    if (!credentialId) return null;
    return {
      credentialId,
      ownerName: typeof body.ownerName === 'string' ? body.ownerName : '',
      botName: typeof body.botName === 'string' ? body.botName : '',
      role: typeof body.role === 'string' ? body.role : '',
      authHeader,
    };
  } catch (err: any) {
    logger.warn({ err: err?.message }, 'whoami verification failed');
    return null;
  }
}

/**
 * Whether luckagent-core lists `botName` for this caller — i.e. the bot is
 * public, owned by the caller's owner, or allow-listed for them. Fails closed.
 */
export async function isBotReachableBy(
  caller: CrossCaller,
  botName: string,
  logger: Logger,
): Promise<boolean> {
  const base = luckagentCoreBaseUrl();
  if (!base) return false;
  try {
    const resp = await fetch(`${base}/api/agents`, {
      headers: { Authorization: caller.authHeader },
      signal: AbortSignal.timeout(AGENTS_LOOKUP_TIMEOUT_MS),
    });
    if (!resp.ok) return false;
    const body = (await resp.json()) as { agents?: Array<{ botName?: unknown }> };
    return Array.isArray(body.agents) && body.agents.some((a) => a?.botName === botName);
  } catch (err: any) {
    logger.warn({ err: err?.message, botName }, 'agent visibility lookup failed');
    return false;
  }
}
