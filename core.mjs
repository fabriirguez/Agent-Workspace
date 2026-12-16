// Read-only data layer. No shell, no transcripts, no paths or identifiers in
// the output. One explicitly selected project per query.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { locale, t } from './i18n/en.mjs';
import { SESSION_KINDS, SESSION_STATES } from './shared/contract.mjs';
import { createRegistry } from './workspace/registry.mjs';

const exec = promisify(execFile);
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// Projects come from the workspace registry (workspace/registry.mjs). The
// default registry is created lazily for the user's home directory; tests and
// the server inject their own.
let sharedRegistry = null;
export const defaultRegistry = () => (sharedRegistry ??= createRegistry());
export const sessionKinds = SESSION_KINDS;
export const sessionStates = SESSION_STATES;
const states = new Set(SESSION_STATES.filter(s => s !== 'unknown'));

// Explicit, machine-readable description of what this build can and cannot do.
export const appInfo = Object.freeze({
  name: pkg.name,
  version: pkg.version,
  locale,
  capabilities: Object.freeze({
    sessionMonitor: true,
    knowledgeArtifacts: true,
    projectIsolation: true,
    // v1.0 can run agent tasks: read-only by default; write tasks need the
    // project's local policy and an owner approval in the panel.
    readOnly: false,
    taskDelegation: true,
    agentHierarchy: true,
    transcriptAccess: false,
    shellExecution: false,
    readOnlyByDefault: true,
    writeTasksRequireApproval: true,
    knowledgeGraph: true,
    vaults: true,
    projectMemory: true,
    projectRegistry: true,
    portability: true
  })
});

/**
 * Expected failure whose message comes from the dictionary and is safe to
 * return to the host. Any other error is reported as a generic internal error.
 */
export class WorkspaceError extends Error {
  constructor(key, vars) {
    super(t(key, vars));
    this.name = 'WorkspaceError';
    this.key = key;
  }
}

const canonical = p => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * Presence of a regular file at `relative` inside the canonical project root.
 * true = present, false = absent, null = could not be verified, including any
 * path that resolves (through symbolic links) outside the project root.
 *
 * S2-11: the resolved path is inspected with lstat (the final component is
 * never followed) and resolved again afterwards; if the two resolutions differ
 * the path changed concurrently and the result is null. A swap-and-restore
 * between the two resolutions remains possible; the exposure is limited to
 * presence/type metadata, since no file is opened or read.
 */
export async function artifactPresence(rootCanonical, relative, fsOps = { realpath, lstat }) {
  const target = join(rootCanonical, relative);
  let real;
  try {
    real = await fsOps.realpath(target);
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? false : null;
  }
  if (!real.startsWith(rootCanonical + sep)) return null;
  let info;
  try { info = await fsOps.lstat(real); } catch { return null; }
  let again;
  try { again = await fsOps.realpath(target); } catch { return null; }
  if (again !== real) return null;
  return info.isFile();
}

/** The active registry project with this id; WorkspaceError otherwise. */
export function validateProject(project, registry = defaultRegistry()) {
  const state = registry.load();
  if (state.source === 'invalid') throw new WorkspaceError('errors.registryInvalid');
  // First run: nothing is registered yet, so say how to register a project.
  if (state.source !== 'invalid' && registry.projects().length === 0) throw new WorkspaceError('errors.noProjects');
  const info = registry.get(project);
  if (!info) throw new WorkspaceError('errors.projectNotAllowed');
  return info;
}

/** The project id to use when a call names none: the registry default. */
export function resolveProject(project, registry = defaultRegistry()) {
  return project ?? registry.defaultProject() ?? '';
}

export function snapshot(raw, project, home = homedir(), registry = defaultRegistry()) {
  const info = validateProject(project, registry);
  if (!Array.isArray(raw)) throw new WorkspaceError('errors.sessionsFormat');
  // The registry's vetted roots (no links, no overlap with another project)
  // when it describes this home; lexical roots otherwise (tests, fixtures).
  const roots = registry.home === home ? registry.absoluteRoots(project) : info.roots.map(r => canonical(join(home, r)));
  // A session belongs to the project when its directory is one of the
  // project's roots or inside one. Sibling worktrees are separate roots and
  // only count when they are configured.
  const inside = dir => roots.some(root => dir === root || dir.startsWith(root + sep));
  const sessions = raw
    .filter(x => x && typeof x.cwd === 'string' && inside(canonical(x.cwd)))
    .map((x, i) => ({
      label: t('sessions.label', { n: i + 1 }),
      kind: sessionKinds.includes(x.kind) ? x.kind : 'unknown',
      status: states.has(x.status) ? x.status : 'unknown'
    }));
  return { project, projectLabel: info.label, observedAt: new Date().toISOString(), sessions };
}

/**
 * Runs "claude agents --json --all" (fixed arguments, no shell) and returns the
 * parsed rows. Shared by the session monitor and the agent liveness check.
 * Errors are WorkspaceErrors with dictionary messages; the raw CLI error is
 * never forwarded because it may contain paths or session details.
 */
export async function listClaudeSessions({ home = homedir(), runner = exec, signal } = {}) {
  if (signal?.aborted) throw new WorkspaceError('errors.cancelled');
  const executable = join(home, '.local/bin/claude');
  let stdout;
  try {
    ({ stdout } = await runner(executable, ['agents', '--json', '--all'], {
      cwd: home,
      timeout: 12000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      killSignal: 'SIGTERM',
      ...(signal ? { signal } : {}),
      env: { ...process.env, PATH: `${join(home, '.local/bin')}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin` }
    }));
  } catch (e) {
    // Never forward the raw CLI error: it may contain paths or session details.
    if (signal?.aborted || e?.name === 'AbortError') throw new WorkspaceError('errors.cancelled');
    throw new WorkspaceError(e?.killed || e?.code === 'ETIMEDOUT' ? 'errors.cliTimeout' : 'errors.cliUnavailable');
  }
  try { return JSON.parse(stdout); } catch { throw new WorkspaceError('errors.cliInvalidJson'); }
}

export async function collect(project, { home = homedir(), runner = exec, signal, registry = defaultRegistry() } = {}) {
  const info = validateProject(project, registry);
  const rows = await listClaudeSessions({ home, runner, signal });
  const data = snapshot(rows, project, home, registry);
  // Knowledge artifacts are looked up in the project's primary root, only when
  // the registry vouches for it (exists, not a link, not shared with another
  // project); otherwise presence cannot be verified.
  const roots = registry.home === home ? registry.absoluteRoots(project) : [canonical(join(home, info.roots[0]))];
  const root = roots[0] ?? null;
  data.knowledge = root === null
    ? { graph: null, report: null, viewer: null }
    : {
      graph: await artifactPresence(root, join('graphify-out', 'graph.json')),
      report: await artifactPresence(root, join('graphify-out', 'GRAPH_REPORT.md')),
      viewer: await artifactPresence(root, join('graphify-out', 'graph.html'))
    };
  data.app = { name: appInfo.name, version: appInfo.version };
  return data;
}
