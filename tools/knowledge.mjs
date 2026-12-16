// Knowledge tool module (v1.0): Graphify graphs and Markdown vaults.
//
//   workspace_knowledge          model + app   read-only graph views
//   workspace_vault              model + app   read-only vault views
//   workspace_knowledge_refresh  app only      `graphify update` for one project
//   workspace_vault_save         app only      new note in the vault write folder
//
// Projects are validated against the registry on every call; the graph is
// read from the project's primary root and the vault from the owner-configured
// `knowledge.vault`. No tool input carries a filesystem path except a
// vault-relative note path, which must be in the vault index. Responses carry
// no absolute path.
//
// knowledgeStates(context) reports the truthful Graphify and Obsidian
// integration states (shared/integrations-contract.mjs Provider entries) for
// the integrations tool; it is exported, not registered.
import { t } from '../i18n/en.mjs';
import { resolveProject, validateProject, WorkspaceError } from '../core.mjs';
import {
  KNOWLEDGE_INPUT_KEYS, KNOWLEDGE_REFRESH_INPUT_KEYS, KNOWLEDGE_REFRESH_TOOL, KNOWLEDGE_TOOL, KnowledgeInput, KnowledgeOutput,
  KnowledgeRefreshInput, KnowledgeRefreshOutput, VAULT_INPUT_KEYS, VAULT_SAVE_INPUT_KEYS, VAULT_SAVE_TOOL, VAULT_TOOL,
  VaultInput, VaultOutput, VaultSaveInput, VaultSaveOutput
} from '../shared/knowledge-contract.mjs';
import { homeReal, primaryRoot } from '../knowledge/fs.mjs';
import { createGraphStore, graphFilePresent, GraphQueryError, queryGraph, reportExcerpt } from '../knowledge/graph.mjs';
import { createDetector, createRefresher, graphifyCandidates, runGraphifyUpdate } from '../knowledge/graphify-cli.mjs';
import { createVaultIndexer, detectObsidianApp, detectVault, queryVault, saveDocument, VaultQueryError, VaultSaveError, writeFolderUsable } from '../knowledge/vault.mjs';

const SAVE_ERRORS = Object.freeze({ notWritable: 'notWritable', tooLarge: 'saveTooLarge', conflict: 'saveConflict', failed: 'saveFailed' });

// One service per server context, shared by the tools and knowledgeStates.
const services = new WeakMap();

function service(context) {
  let s = services.get(context);
  if (!s) {
    s = createService(context);
    services.set(context, s);
  }
  return s;
}

/**
 * Injectable dependencies (context.deps.knowledge, for tests):
 * now, env, graphifyCandidates, versionTimeoutMs, refreshTimeoutMs,
 * killGraceMs, graphBytesMax, vaultFilesMax, obsidianAppPath.
 */
function createService(context) {
  const registry = context.registry;
  const deps = context.deps?.knowledge ?? {};
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const graphs = createGraphStore({ now, bytesMax: deps.graphBytesMax });
  const detect = createDetector(() => ({
    home: registry.home,
    env,
    candidates: deps.graphifyCandidates ?? graphifyCandidates(registry.home, env),
    timeoutMs: deps.versionTimeoutMs
  }), { now });
  const refresher = createRefresher();
  const vaults = createVaultIndexer({ now, filesMax: deps.vaultFilesMax });

  const projectOf = requested => validateProject(resolveProject(requested, registry), registry);
  const base = info => ({ project: info.id, projectLabel: info.label, observedAt: new Date(now()).toISOString(), app: context.appMeta });

  async function graphState(info) {
    const detected = await detect();
    const status = {
      state: 'disabled', generator: 'graphify', version: detected.version, builtAt: null, ageHours: null, stale: false,
      nodes: 0, edges: 0, communities: 0, refreshAvailable: false
    };
    if (!info.knowledge.graphify) return { status, loaded: null, root: null };
    const root = primaryRoot(registry, info);
    const loaded = root ? await graphs.load(root) : { state: 'missing' };
    status.state = loaded.state;
    status.refreshAvailable = detected.installed && root !== null && await graphFilePresent(root);
    if (loaded.state === 'available') {
      Object.assign(status, await graphs.freshness(root, loaded), {
        nodes: loaded.graph.nodes.length,
        edges: loaded.graph.edges.length,
        communities: loaded.graph.communities.size
      });
    }
    return { status, loaded, root };
  }

  async function knowledge(args) {
    const info = projectOf(args.project);
    const { status, loaded, root } = await graphState(info);
    let result = { summary: null, nodes: [], edges: [], path: null, truncated: false };
    if (loaded?.state === 'available') {
      try {
        result = queryGraph(loaded.graph, args);
      } catch (e) {
        if (e instanceof GraphQueryError) throw new WorkspaceError(`knowledge.errors.${e.code}`);
        throw e;
      }
      if (result.summary) result.summary.report = await reportExcerpt(root, homeReal(registry));
    }
    return { ...base(info), graph: status, view: args.view, ...result };
  }

  async function refresh(args) {
    const info = projectOf(args.project);
    const finish = async (state, durationMs) => ({ ...base(info), refresh: { state, durationMs, graph: (await graphState(info)).status } });
    if (!info.knowledge.graphify) return finish('disabled', null);
    // Registered synchronously, before any await: a concurrent call for the
    // same project sees it and answers "busy".
    const run = refresher.run(info.id, async () => {
      const detected = await detect();
      const root = primaryRoot(registry, info);
      if (!detected.installed || root === null || !(await graphFilePresent(root))) return { state: 'not-available', durationMs: null };
      const r = await runGraphifyUpdate({
        bin: detected.path, root, home: registry.home, env, now,
        timeoutMs: deps.refreshTimeoutMs, killGraceMs: deps.killGraceMs
      });
      return { state: r.ok ? 'completed' : 'failed', durationMs: r.durationMs };
    });
    if (run === null) return finish('busy', null);
    const r = await run;
    return finish(r.state, r.durationMs);
  }

  async function vaultState(info) {
    const v = await detectVault(info, { home: registry.home });
    let index = null;
    let state = v.state;
    if (v.state === 'available') {
      try { index = await vaults.index(v.root); } catch { state = 'unavailable'; }
    }
    const writable = index !== null && await writeFolderUsable(v.root, v.writeFolder);
    return {
      v,
      index,
      status: { state, notes: index?.notes.length ?? 0, indexedAt: index?.indexedAt ?? null, writable, truncated: index?.truncated ?? false }
    };
  }

  async function vault(args) {
    const info = projectOf(args.project);
    const { index, status } = await vaultState(info);
    let result = { notes: [], note: null, tags: null };
    if (index) {
      try {
        result = await queryVault(index, args);
      } catch (e) {
        if (e instanceof VaultQueryError) throw new WorkspaceError(`knowledge.errors.${e.code}`);
        throw e;
      }
    }
    return { ...base(info), vault: status, view: args.view, ...result };
  }

  async function save(args) {
    const info = projectOf(args.project);
    const v = await detectVault(info, { home: registry.home });
    if (v.state !== 'available') throw new WorkspaceError('knowledge.errors.vaultUnavailable');
    let saved;
    try {
      saved = await saveDocument({ root: v.root, writeFolder: v.writeFolder, kind: args.kind, title: args.title, content: args.content, source: args.source ?? null, now });
    } catch (e) {
      if (e instanceof VaultSaveError) throw new WorkspaceError(`knowledge.errors.${SAVE_ERRORS[e.code] ?? 'saveFailed'}`);
      throw e;
    }
    vaults.invalidate(v.root);
    return { ...base(info), saved };
  }

  return { registry, deps, now, detect, knowledge, refresh, vault, save };
}

/** Tool definitions (tools/kit.mjs) of the knowledge module. */
export function knowledgeTools(context) {
  const s = service(context);
  return [
    {
      name: KNOWLEDGE_TOOL,
      title: t('knowledge.mcp.knowledgeTitle'),
      description: t('knowledge.mcp.knowledgeDescription'),
      input: KnowledgeInput,
      inputKeys: KNOWLEDGE_INPUT_KEYS,
      output: KnowledgeOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      idempotent: true,
      handler: args => s.knowledge(args)
    },
    {
      name: VAULT_TOOL,
      title: t('knowledge.mcp.vaultTitle'),
      description: t('knowledge.mcp.vaultDescription'),
      input: VaultInput,
      inputKeys: VAULT_INPUT_KEYS,
      output: VaultOutput,
      visibility: ['model', 'app'],
      readOnly: true,
      idempotent: true,
      handler: args => s.vault(args)
    },
    {
      name: KNOWLEDGE_REFRESH_TOOL,
      title: t('knowledge.mcp.refreshTitle'),
      description: t('knowledge.mcp.refreshDescription'),
      input: KnowledgeRefreshInput,
      inputKeys: KNOWLEDGE_REFRESH_INPUT_KEYS,
      output: KnowledgeRefreshOutput,
      visibility: ['app'],
      readOnly: false,
      destructive: false,
      idempotent: false,
      handler: args => s.refresh(args)
    },
    {
      name: VAULT_SAVE_TOOL,
      title: t('knowledge.mcp.saveTitle'),
      description: t('knowledge.mcp.saveDescription'),
      input: VaultSaveInput,
      inputKeys: VAULT_SAVE_INPUT_KEYS,
      output: VaultSaveOutput,
      visibility: ['app'],
      readOnly: false,
      destructive: false,
      idempotent: false,
      handler: args => s.save(args)
    }
  ];
}

/**
 * Truthful integration states of Graphify and Obsidian, as Provider entries of
 * shared/integrations-contract.mjs. `refresh` re-runs the Graphify detection.
 *
 * Graphify: unavailable (not installed, no graph to read), limited (not
 * installed or not verified, but existing graphs are readable), configured
 * (installed and enabled for at least one project) or available (installed,
 * enabled for none).
 * Obsidian: the application is optional; vault support works on plain
 * Markdown folders. configured (a vault is configured and usable), limited
 * (no usable vault and/or the application is not installed) or available
 * (application installed, no vault configured).
 */
export async function knowledgeStates(context, { refresh = false } = {}) {
  const s = service(context);
  const { registry, deps } = s;
  const checkedAt = new Date(s.now()).toISOString();
  const projects = registry.projects();

  const detected = await s.detect(refresh);
  const graphEnabled = projects.filter(p => p.knowledge.graphify);
  let graphs = 0;
  for (const p of graphEnabled) {
    const root = primaryRoot(registry, p);
    if (root && await graphFilePresent(root)) graphs += 1;
  }
  let graphify;
  if (!detected.installed) graphify = graphs > 0 ? ['limited', 'not-installed-graphs-readable'] : ['unavailable', 'not-installed'];
  else if (detected.version === null) graphify = ['limited', 'version-not-verified'];
  else if (graphEnabled.length > 0) graphify = ['configured', 'enabled-for-projects'];
  else graphify = ['available', 'installed'];

  const app = detectObsidianApp(deps.obsidianAppPath);
  const vaultProjects = projects.filter(p => p.knowledge.vault);
  let usable = 0;
  for (const p of vaultProjects) if ((await detectVault(p, { home: registry.home })).state === 'available') usable += 1;
  let obsidian;
  if (vaultProjects.length > 0) {
    obsidian = usable > 0 ? ['configured', app ? 'vault-configured' : 'vault-configured-app-not-installed'] : ['limited', 'vault-not-found'];
  } else {
    obsidian = app ? ['available', 'app-installed-no-vault'] : ['limited', 'app-not-installed-plain-folders'];
  }

  return [
    {
      id: 'graphify', label: t('knowledge.providers.graphify'), state: graphify[0], version: detected.version,
      capabilities: ['knowledge'], reason: graphify[1], projectsEnabled: graphEnabled.length, checkedAt
    },
    {
      id: 'obsidian', label: t('knowledge.providers.obsidian'), state: obsidian[0], version: null,
      capabilities: ['knowledge'], reason: obsidian[1], projectsEnabled: vaultProjects.length, checkedAt
    }
  ];
}
