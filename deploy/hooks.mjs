// Claude Code hook configuration for the Agent Workspace event collector
// (ADR-004 section 10). Two activation modes:
//
// - Session-scoped: a new settings file that holds only the collector hooks,
//   for `claude --settings <file>` in one session. Nothing persistent changes.
// - User-level: a reversible registration in an explicitly given Claude Code
//   settings file. Only the matcher groups this tool appends are touched;
//   every other hook and setting is preserved as parsed. The registration is
//   recorded in <root>/hooks.json (mode 0600) with a history for rollback,
//   checked for drift before every change, and written with the snapshot
//   comparison, exact backup and atomic rename of the Claude Desktop
//   configuration (ADR-003).
//
// The collector always comes from a release recorded in the deployment ledger
// that verifies against its trusted manifest and contains events/collector.mjs.
//
// A user-level hook runs in every Claude Code session of the user (including
// TRAE's bundled CLI) and receives payloads from every project before the
// collector drops those outside approved projects. It is not project-scoped
// execution.
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJsonObject, restoreConfig, unpreservableValues, writeJsonObject } from './config-store.mjs';
import { ENVIRONMENT_NAMES, resolveTarget } from './environments.mjs';
import { DeployError } from './errors.mjs';
import { readLedger, trustedRelease } from './ledger.mjs';
import { withLock } from './lock.mjs';
import { defaultRoot } from './operations.mjs';
import { checkNode, releaseDir, verifyRelease } from './release.mjs';

/** Argument that identifies hooks written by this tool. */
export const HOOK_MARKER = '--agent-workspace-hook';
export const HOOK_TIMEOUT_SECONDS = 10;
export const TOOL_MATCHER = 'Agent|Task|SendMessage';
export const LIFECYCLE_EVENTS = Object.freeze(['SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'Interrupt']);
export const TOOL_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
export const HOOK_EVENTS = Object.freeze([...LIFECYCLE_EVENTS, ...TOOL_EVENTS]);
/** Collector entry point, relative to a release directory. */
export const COLLECTOR_PATH = 'events/collector.mjs';
export const HOOKS_LEDGER_FILE = 'hooks.json';

const SETTINGS_ERRORS = Object.freeze({
  unreadable: 'deploy.hooks.errors.settingsUnreadable',
  shape: 'deploy.hooks.errors.settingsShape',
  notPreservable: 'deploy.hooks.errors.settingsNotPreservable',
  changed: 'deploy.hooks.errors.settingsChanged'
});
const COLLECTOR_MODES = new Set(['100644', '100755']);

const plainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => JSON.parse(JSON.stringify(v));
const inside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
const describe = r => (r ? `${r.environment}/${r.commit}` : null);

function absolutePath(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new DeployError('deploy.hooks.errors.relativePath', { path: String(value) });
  return value;
}

// ------------------------------------------------------------ hook content

/**
 * The collector command hook (exec form, asynchronous, bounded). `configFile`
 * is the workspace registry the collector maps projects with (v1.0); without
 * it no project is registered and the collector records nothing.
 */
export function hookCommand({ node, collector, dataDir, configFile }) {
  const config = configFile === undefined ? [] : ['--config', absolutePath(configFile)];
  return {
    type: 'command',
    command: absolutePath(node),
    args: [absolutePath(collector), '--data', absolutePath(dataDir), ...config, HOOK_MARKER, '1'],
    timeout: HOOK_TIMEOUT_SECONDS,
    async: true
  };
}

/**
 * The `hooks` object for the collector: one matcher group per event, with the
 * agent-tool matcher on the tool events. Every path must be absolute.
 */
export function hookGroups(paths) {
  const hook = hookCommand(paths);
  const groups = {};
  for (const event of LIFECYCLE_EVENTS) groups[event] = [{ hooks: [clone(hook)] }];
  for (const event of TOOL_EVENTS) groups[event] = [{ matcher: TOOL_MATCHER, hooks: [clone(hook)] }];
  return groups;
}

const markedHook = h => plainObject(h) && (
  (Array.isArray(h.args) && h.args.includes(HOOK_MARKER)) ||
  (typeof h.command === 'string' && h.command.includes(HOOK_MARKER)));

/** True for a matcher group that carries this tool's marker in any hook. */
export const isAgentWorkspaceGroup = g => plainObject(g) && Array.isArray(g.hooks) && g.hooks.some(markedHook);

// -------------------------------------------------------- session settings

/**
 * Writes `{ hooks }` for one session to `file` (mode 0600). The file is
 * created atomically and never overwrites an existing one.
 */
export async function writeSessionSettings({ file, node, collector, dataDir, configFile }) {
  absolutePath(file);
  const settings = { hooks: hookGroups({ node, collector, dataDir, configFile }) };
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.aw-tmp-${process.pid}`;
  await rm(temp, { force: true });
  await writeFile(temp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    await link(temp, file);
  } catch (e) {
    if (e.code === 'EEXIST') throw new DeployError('deploy.hooks.errors.outExists', { file });
    throw e;
  } finally {
    await rm(temp, { force: true });
  }
  return settings;
}

// --------------------------------------------------------------- releases

/**
 * Checks the collector of the release of `commit` in `env` against the
 * trusted ledger metadata. Returns `{ problems, release }`; throws the
 * ledger's own errors for missing or conflicting records.
 */
async function inspectCollector(root, ledger, env, commit, node) {
  const trusted = trustedRelease(ledger, env, commit);
  const directory = releaseDir(root, env, commit);
  if (!trusted || trusted.directory !== directory) throw new DeployError('deploy.errors.inconsistentRecords', { env, commit });
  const files = trusted.manifest.files;
  if (!Object.hasOwn(files, COLLECTOR_PATH) || !COLLECTOR_MODES.has(files[COLLECTOR_PATH]?.mode)) return { problems: ['no-collector'] };
  const facts = await verifyRelease(directory, trusted, { node });
  return {
    problems: facts.problems,
    release: { environment: env, commit, version: facts.version, directory, manifestDigest: trusted.manifest.digest, collector: join(directory, COLLECTOR_PATH) }
  };
}

/**
 * The verified collector of the current release of `env`. Refuses when no
 * release is recorded, when it fails verification (runtime checks use
 * `node`), or when it has no events/collector.mjs.
 */
export async function resolveCollector({ root, env, node }) {
  const target = resolveTarget({ env });
  const ledger = await readLedger(root);
  const current = ledger.environments[target.env].current;
  if (current?.kind !== 'release') throw new DeployError('deploy.hooks.errors.noRelease', { env: target.env });
  const { problems, release } = await inspectCollector(root, ledger, target.env, current.commit, node);
  if (problems.includes('no-collector')) throw new DeployError('deploy.hooks.errors.noCollector', { env: target.env, commit: current.commit });
  if (problems.length) throw new DeployError('deploy.hooks.errors.releaseInvalid', { env: target.env, commit: current.commit, problems: problems.join(', ') });
  return release;
}

// ----------------------------------------------------------------- context

function hooksContext(opts = {}, { settings = true } = {}) {
  const root = resolve(opts.root ?? defaultRoot());
  const rawNode = opts.node ?? process.execPath;
  if (typeof rawNode !== 'string' || !rawNode.includes('/')) throw new DeployError('deploy.errors.nodePath', { node: String(rawNode) });
  let settingsPath;
  if (settings) {
    // No default: the settings file to change is always named explicitly.
    if (typeof opts.settingsPath !== 'string' || opts.settingsPath === '') throw new DeployError('deploy.errors.missingOption', { name: '--user-settings' });
    settingsPath = resolve(opts.settingsPath);
  }
  const ctx = {
    root,
    settingsPath,
    node: resolve(rawNode),
    dataDir: resolve(opts.dataDir ?? join(root, 'data')),
    configFile: join(root, 'config', 'workspace.json'),
    now: opts.now ?? (() => new Date().toISOString()),
    seams: opts.seams ?? {}
  };
  assertOutsideReleases(ctx, ctx.dataDir);
  return ctx;
}

/** Nothing this tool writes or points the collector at may live in a release. */
function assertOutsideReleases(ctx, path) {
  if (ENVIRONMENT_NAMES.some(env => inside(path, join(ctx.root, env)))) throw new DeployError('deploy.hooks.errors.pathInsideRelease', { path });
}

/**
 * Session-scoped activation: resolves the verified collector of `env` and
 * writes a new settings file `out` for `claude --settings <out>`.
 */
export async function createSessionSettings(opts = {}) {
  const ctx = hooksContext(opts, { settings: false });
  if (typeof opts.out !== 'string' || opts.out === '') throw new DeployError('deploy.errors.missingOption', { name: '--out' });
  const file = resolve(opts.out);
  assertOutsideReleases(ctx, file);
  const nodeVersion = await checkNode(ctx.node);
  const release = await resolveCollector({ root: ctx.root, env: opts.env, node: ctx.node });
  const settings = await writeSessionSettings({ file, node: ctx.node, collector: release.collector, dataDir: ctx.dataDir, configFile: ctx.configFile });
  return { file, release, node: ctx.node, nodeVersion, dataDir: ctx.dataDir, settings };
}

// ------------------------------------------------------------- hooks ledger

function validRegistration(r) {
  if (!plainObject(r) || !plainObject(r.groups)) return false;
  if (![r.settingsPath, r.node, r.collector, r.dataDir, r.releaseDirectory].every(p => typeof p === 'string' && isAbsolute(p))) return false;
  if (!ENVIRONMENT_NAMES.includes(r.environment) || typeof r.commit !== 'string') return false;
  if (typeof r.createdFile !== 'boolean' || typeof r.createdHooksKey !== 'boolean' || !Array.isArray(r.createdEvents)) return false;
  const events = Object.keys(r.groups);
  if (!events.length || !r.createdEvents.every(e => events.includes(e))) return false;
  // Every recorded hook runs the recorded collector with the recorded Node.
  return events.every(event => HOOK_EVENTS.includes(event) && Array.isArray(r.groups[event]) && r.groups[event].length > 0 &&
    r.groups[event].every(g => plainObject(g) && Array.isArray(g.hooks) && g.hooks.length > 0 && g.hooks.every(h =>
      plainObject(h) && h.command === r.node && Array.isArray(h.args) && h.args[0] === r.collector && h.args.includes(HOOK_MARKER))));
}

export async function readHooksLedger(root) {
  let text;
  try { text = await readFile(join(root, HOOKS_LEDGER_FILE), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { schema: 1, current: null, history: [], log: [] };
    throw new DeployError('deploy.hooks.errors.ledgerInvalid');
  }
  let ledger;
  try { ledger = JSON.parse(text); } catch { throw new DeployError('deploy.hooks.errors.ledgerInvalid'); }
  if (ledger?.schema !== 1 || !Array.isArray(ledger.history) || !Array.isArray(ledger.log) ||
      (ledger.current !== null && !validRegistration(ledger.current)) || !ledger.history.every(validRegistration)) {
    throw new DeployError('deploy.hooks.errors.ledgerInvalid');
  }
  return ledger;
}

async function writeHooksLedger(root, ledger) {
  const file = join(root, HOOKS_LEDGER_FILE);
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
  await rename(temp, file);
}

// ---------------------------------------------------------- settings file

/** Reads the settings file; a symbolic link or non-regular file is refused. */
async function readSettings(file) {
  try {
    const st = await lstat(file);
    if (!st.isFile()) throw new DeployError('deploy.hooks.errors.settingsNotRegular', { file });
  } catch (e) {
    if (e instanceof DeployError) throw e;
    if (e.code !== 'ENOENT') throw new DeployError(SETTINGS_ERRORS.unreadable, { file });
  }
  return readJsonObject(file, SETTINGS_ERRORS);
}

/** The `hooks` object (or null when absent); any other shape is refused. */
function hooksOf(settings, file) {
  if (!Object.hasOwn(settings, 'hooks')) return null;
  const hooks = settings.hooks;
  if (!plainObject(hooks) || Object.values(hooks).some(list => !Array.isArray(list))) throw new DeployError(SETTINGS_ERRORS.shape, { file });
  return hooks;
}

function markedGroups(hooks) {
  const byEvent = new Map();
  for (const [event, list] of Object.entries(hooks ?? {})) {
    const mine = list.filter(isAgentWorkspaceGroup);
    if (mine.length) byEvent.set(event, mine);
  }
  return byEvent;
}

const countMarked = hooks => [...markedGroups(hooks).values()].reduce((n, list) => n + list.length, 0);

/** True when the marked groups are exactly the recorded ones, per event. */
function registrationPresent(hooks, registration) {
  const actual = markedGroups(hooks);
  const events = new Set([...actual.keys(), ...Object.keys(registration.groups)]);
  for (const event of events) {
    const remaining = [...(actual.get(event) ?? [])];
    const expected = Object.hasOwn(registration.groups, event) ? registration.groups[event] : [];
    if (remaining.length !== expected.length) return false;
    for (const group of expected) {
      const i = remaining.findIndex(g => isDeepStrictEqual(g, group));
      if (i < 0) return false;
      remaining.splice(i, 1);
    }
  }
  return true;
}

function assertRecordedState(hooks, registration, file) {
  if (registration) {
    if (!registrationPresent(hooks, registration)) throw new DeployError('deploy.hooks.errors.drift', { file });
    return;
  }
  const count = countMarked(hooks);
  if (count) throw new DeployError('deploy.hooks.errors.unrecordedHooks', { file, count });
}

function assertRecordedPath(registration, file) {
  if (registration && registration.settingsPath !== file) {
    throw new DeployError('deploy.hooks.errors.otherSettingsPath', { recorded: registration.settingsPath, file });
  }
}

/**
 * Appends `groups` to the event arrays. Returns which containers this tool
 * created: new ones, plus those the replaced registration (`inherited`) had
 * created and that still exist.
 */
function applyGroups(settings, groups, inherited) {
  let createdHooksKey = Boolean(inherited?.createdHooksKey);
  if (!Object.hasOwn(settings, 'hooks')) { settings.hooks = {}; createdHooksKey = true; }
  const createdEvents = [];
  for (const event of Object.keys(groups)) {
    if (!Object.hasOwn(settings.hooks, event)) { settings.hooks[event] = []; createdEvents.push(event); }
    else if (inherited?.createdEvents.includes(event)) createdEvents.push(event);
    settings.hooks[event].push(...clone(groups[event]));
  }
  return { createdHooksKey, createdEvents };
}

/** Removes exactly the recorded groups, which must be present. */
function removeGroups(settings, registration) {
  for (const event of Object.keys(registration.groups)) {
    const list = settings.hooks[event];
    for (const group of registration.groups[event]) list.splice(list.findIndex(g => isDeepStrictEqual(g, group)), 1);
  }
}

/** Deletes an event array or the `hooks` key only if the registration created it and it is empty. */
function pruneCreated(settings, registration) {
  const hooks = settings.hooks;
  if (!hooks) return;
  for (const event of registration.createdEvents) {
    if (Object.hasOwn(hooks, event) && hooks[event].length === 0) delete hooks[event];
  }
  if (registration.createdHooksKey && Object.keys(hooks).length === 0) delete settings.hooks;
}

/**
 * Replaces the registration `previous` (or nothing) with `groups`. Containers
 * are pruned only after the new groups are in place, so an upgrade or a
 * rollback keeps the position of every event key.
 */
function replaceGroups(settings, previous, groups) {
  if (previous) removeGroups(settings, previous);
  const created = groups ? applyGroups(settings, groups, previous) : null;
  if (previous) pruneCreated(settings, previous);
  return created;
}

/** Writes the settings, then the hooks ledger; restores the settings if the ledger write fails. */
async function commitSettings(ctx, snapshot, value, ledger) {
  const { backup, written } = await writeJsonObject(ctx.settingsPath, value, snapshot, { errors: SETTINGS_ERRORS, seams: ctx.seams });
  try {
    await (ctx.seams.writeLedger ?? writeHooksLedger)(ctx.root, ledger);
  } catch {
    const restored = await restoreConfig(ctx.settingsPath, snapshot, written);
    throw new DeployError(restored ? 'deploy.hooks.errors.ledgerWriteFailed' : 'deploy.hooks.errors.ledgerWriteFailedNoRestore');
  }
  return backup;
}

// -------------------------------------------------------- user-level hooks

/**
 * Registers the collector of the current `env` release in `settingsPath`, or
 * upgrades the recorded registration. Requires `approved: true`.
 */
export async function installUserHooks(opts = {}) {
  const ctx = hooksContext(opts);
  if (opts.approved !== true) throw new DeployError('deploy.hooks.errors.approvalRequired');
  return withLock(ctx.root, async () => {
    const nodeVersion = await checkNode(ctx.node);
    const release = await resolveCollector({ root: ctx.root, env: opts.env, node: ctx.node });
    const groups = hookGroups({ node: ctx.node, collector: release.collector, dataDir: ctx.dataDir, configFile: ctx.configFile });
    const ledger = await readHooksLedger(ctx.root);
    const previous = ledger.current;
    assertRecordedPath(previous, ctx.settingsPath);
    const snapshot = await readSettings(ctx.settingsPath);
    assertRecordedState(hooksOf(snapshot.value, ctx.settingsPath), previous, ctx.settingsPath);
    if (previous && isDeepStrictEqual(previous.groups, groups)) return { changed: false, registration: previous };
    const created = replaceGroups(snapshot.value, previous, groups);
    const next = {
      settingsPath: ctx.settingsPath,
      environment: release.environment,
      commit: release.commit,
      version: release.version,
      releaseDirectory: release.directory,
      manifestDigest: release.manifestDigest,
      collector: release.collector,
      node: ctx.node,
      nodeVersion,
      dataDir: ctx.dataDir,
      groups,
      createdFile: previous ? previous.createdFile : snapshot.text === undefined,
      ...created,
      installedAt: ctx.now()
    };
    if (previous) ledger.history.push(previous);
    ledger.current = next;
    ledger.log.push({ at: ctx.now(), action: 'install', settingsPath: ctx.settingsPath, from: describe(previous), to: describe(next) });
    const backup = await commitSettings(ctx, snapshot, snapshot.value, ledger);
    return { changed: true, registration: next, previous, backup };
  });
}

/**
 * Removes exactly the recorded groups. The parsed file then equals its state
 * before the registration (a file this tool created and left empty is
 * deleted). `rollbackUserHooks` can re-install the removed registration.
 */
export async function removeUserHooks(opts = {}) {
  const ctx = hooksContext(opts);
  return withLock(ctx.root, async () => {
    const ledger = await readHooksLedger(ctx.root);
    const current = ledger.current;
    if (!current) throw new DeployError('deploy.hooks.errors.notInstalled');
    assertRecordedPath(current, ctx.settingsPath);
    const snapshot = await readSettings(ctx.settingsPath);
    assertRecordedState(hooksOf(snapshot.value, ctx.settingsPath), current, ctx.settingsPath);
    replaceGroups(snapshot.value, current, null);
    const value = current.createdFile && Object.keys(snapshot.value).length === 0 ? undefined : snapshot.value;
    ledger.history.push(current);
    ledger.current = null;
    ledger.log.push({ at: ctx.now(), action: 'remove', settingsPath: ctx.settingsPath, from: describe(current), to: null });
    const backup = await commitSettings(ctx, snapshot, value, ledger);
    return { changed: true, registration: null, previous: current, backup };
  });
}

/**
 * Restores the previous registration from the history after re-verifying its
 * release and Node binary. Requires `approved: true`, because it writes a
 * user-level hook.
 */
export async function rollbackUserHooks(opts = {}) {
  const ctx = hooksContext(opts);
  if (opts.approved !== true) throw new DeployError('deploy.hooks.errors.approvalRequired');
  return withLock(ctx.root, async () => {
    const ledger = await readHooksLedger(ctx.root);
    const restore = ledger.history.at(-1);
    if (!restore) throw new DeployError('deploy.hooks.errors.noRollbackTarget');
    const current = ledger.current;
    assertRecordedPath(current, ctx.settingsPath);
    assertRecordedPath(restore, ctx.settingsPath);
    let problems;
    try {
      const inspected = await inspectCollector(ctx.root, await readLedger(ctx.root), restore.environment, restore.commit, restore.node);
      problems = inspected.problems;
      if (!problems.length && (inspected.release.collector !== restore.collector || inspected.release.directory !== restore.releaseDirectory)) problems = ['inconsistent-records'];
      if (!problems.length) await checkNode(restore.node);
    } catch (e) {
      if (!(e instanceof DeployError)) throw e;
      problems = [e.message];
    }
    if (problems.length) throw new DeployError('deploy.hooks.errors.rollbackTargetInvalid', { problems: problems.join(', ') });
    const snapshot = await readSettings(ctx.settingsPath);
    assertRecordedState(hooksOf(snapshot.value, ctx.settingsPath), current, ctx.settingsPath);
    const created = replaceGroups(snapshot.value, current, restore.groups);
    const next = { ...restore, createdFile: current ? current.createdFile : snapshot.text === undefined, ...created, restoredAt: ctx.now() };
    ledger.history.pop();
    ledger.current = next;
    ledger.log.push({ at: ctx.now(), action: 'rollback', settingsPath: ctx.settingsPath, from: describe(current), to: describe(next) });
    const backup = await commitSettings(ctx, snapshot, snapshot.value, ledger);
    return { changed: true, registration: next, previous: current, backup };
  });
}

/** Read-only report of the registration, the settings file and the collector release. */
export async function userHooksStatus(opts = {}) {
  const ctx = hooksContext(opts);
  const ledger = await readHooksLedger(ctx.root);
  const current = ledger.current;
  const out = {
    settingsPath: ctx.settingsPath,
    recordedSettingsPath: current?.settingsPath ?? null,
    registration: current ? {
      environment: current.environment, commit: current.commit, version: current.version,
      installedAt: current.installedAt, events: Object.keys(current.groups),
      collector: current.collector, node: current.node, dataDir: current.dataDir
    } : null,
    settingsExists: false,
    settingsReadable: true,
    settingsPreservable: true,
    unpreservablePaths: [],
    hooksMatch: null,
    unrecordedGroups: 0,
    problems: [],
    rollbackTarget: describe(ledger.history.at(-1) ?? null)
  };
  let hooks = null;
  try {
    const snapshot = await readSettings(ctx.settingsPath);
    out.settingsExists = snapshot.text !== undefined;
    const issues = snapshot.text === undefined ? [] : unpreservableValues(snapshot.text);
    out.settingsPreservable = issues.length === 0;
    out.unpreservablePaths = issues.map(x => x.path);
    hooks = hooksOf(snapshot.value, ctx.settingsPath);
  } catch (e) {
    if (!(e instanceof DeployError)) throw e;
    out.settingsReadable = false;
  }
  if (out.settingsReadable) {
    if (current && current.settingsPath === ctx.settingsPath) out.hooksMatch = registrationPresent(hooks, current);
    else out.unrecordedGroups = countMarked(hooks);
  }
  if (current) {
    try {
      const inspected = await inspectCollector(ctx.root, await readLedger(ctx.root), current.environment, current.commit, current.node);
      out.problems = inspected.problems;
      if (inspected.release && inspected.release.collector !== current.collector) out.problems.push('inconsistent-records');
    } catch (e) {
      if (!(e instanceof DeployError)) throw e;
      out.problems = [{ 'deploy.errors.noManifest': 'no-manifest', 'deploy.errors.ledgerInvalid': 'ledger-invalid' }[e.key] ?? 'inconsistent-records'];
    }
  }
  return out;
}
