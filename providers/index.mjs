// Provider adapters and truthful integration states
// (shared/integrations-contract.mjs).
//
//   claude-code  connected only after a task run of this workspace succeeded
//                (recorded in <data>/runtime/providers.json); otherwise
//                available when the CLI is installed.
//   codex        connected when `codex login status` reports a login,
//                requires-authorization when it reports none, available when
//                the status is unknown.
//   trae         limited (observation and handoff) when the app is installed.
//   chatgpt      limited (handoff-only); no API use.
// Anything not installed is unavailable. Nothing is shown as connected
// without evidence from this machine.
import { join } from 'node:path';
import { Provider } from '../shared/integrations-contract.mjs';
import { t } from '../i18n/en.mjs';
import { existingDirs, readJson, writeAtomic } from '../tasks/fsafe.mjs';
import { createClaudeCodeAdapter } from './claude-code.mjs';
import { createCodexAdapter } from './codex.mjs';
import { createChatGptAdapter, createTraeAdapter } from './handoff.mjs';

export const PROVIDER_ORDER = Object.freeze(['claude-code', 'codex', 'trae', 'chatgpt']);
export const VERIFIED_FILE = 'providers.json';
export const DETECT_TTL_MS = 5 * 60_000;

/** The four adapters. `options[id]` overrides adapter options (tests: stub binaries). */
export function createProviders({ home, options = {} } = {}) {
  return {
    'claude-code': createClaudeCodeAdapter({ home, ...(options['claude-code'] ?? {}) }),
    codex: createCodexAdapter({ home, ...(options.codex ?? {}) }),
    trae: createTraeAdapter(options.trae ?? {}),
    chatgpt: createChatGptAdapter()
  };
}

/**
 * Records that a task run of `id` succeeded (evidence for "connected"), in
 * the runtime directory the scheduler uses; nothing is created when it is gone.
 */
export function recordVerifiedRun(dataDir, id, at) {
  const dir = existingDirs(dataDir, ['runtime']);
  if (!dir) return;
  const file = join(dir, VERIFIED_FILE);
  let current = {};
  try { current = readJson(file, 16 * 1024) ?? {}; } catch { current = {}; }
  const next = {};
  for (const key of PROVIDER_ORDER) if (typeof current?.[key]?.verifiedAt === 'string') next[key] = { verifiedAt: current[key].verifiedAt };
  next[id] = { verifiedAt: at };
  writeAtomic(file, JSON.stringify(next, null, 2) + '\n');
}

export function verifiedRuns(dataDir) {
  try {
    const value = readJson(join(dataDir, 'runtime', VERIFIED_FILE), 16 * 1024);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Projects whose local policy lets tasks use this execution provider. */
export function enabledProjects(registry, id) {
  if (id !== 'claude-code' && id !== 'codex') return 0;
  return registry.projects().filter(p => p.providers?.[id]?.enabled === true && p.providers?.[id]?.dataSharing === true).length;
}

function stateOf(id, detected, verified) {
  if (!detected.installed) return { state: 'unavailable', reason: 'not-installed' };
  switch (id) {
    case 'claude-code':
      return verified ? { state: 'connected', reason: 'verified-run' } : { state: 'available', reason: 'cli-found' };
    case 'codex':
      if (detected.login === true) return { state: 'connected', reason: 'logged-in' };
      if (detected.login === false) return { state: 'requires-authorization', reason: 'not-logged-in' };
      return { state: 'available', reason: 'status-unknown' };
    case 'trae':
      return { state: 'limited', reason: 'observe-handoff' };
    default:
      return { state: 'limited', reason: 'handoff-only' };
  }
}

/**
 * Creates a detector with a short cache. `states({ refresh })` resolves the
 * Provider[] entries of the integrations contract for the four providers.
 */
export function createDetector({ adapters, registry, dataDir, now = () => new Date(), ttlMs = DETECT_TTL_MS }) {
  let cache = null;
  let inflight = null;
  async function detectAll() {
    const at = now();
    const detected = {};
    await Promise.all(PROVIDER_ORDER.map(async id => {
      try { detected[id] = await adapters[id].detect(); } catch { detected[id] = { installed: false, version: null }; }
    }));
    return { at, detected };
  }
  return {
    async states({ refresh = false } = {}) {
      if (refresh || !cache || now().getTime() - cache.at.getTime() > ttlMs) {
        inflight ??= detectAll().finally(() => { inflight = null; });
        cache = await inflight;
      }
      const verified = verifiedRuns(dataDir);
      return PROVIDER_ORDER.map(id => {
        const d = cache.detected[id];
        const { state, reason } = stateOf(id, d, typeof verified[id]?.verifiedAt === 'string');
        return Provider.parse({
          id,
          label: t(`integrations.providers.${id}`),
          state,
          version: typeof d.version === 'string' ? d.version.slice(0, 60) : null,
          capabilities: d.installed ? [...adapters[id].capabilities] : [],
          reason,
          projectsEnabled: enabledProjects(registry, id),
          checkedAt: cache.at.toISOString()
        });
      });
    }
  };
}
