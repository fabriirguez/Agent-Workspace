// Deployment operations for the staging and production environments.
//
//   stage    --commit <ref>   build a staging release and point agent-workspace-staging at it
//   promote  --commit <sha>   rebuild the exact staged commit as a production release,
//                             require an identical UI bundle, point agent-workspace at it
//   rollback --env <env>      restore the previous approved deployment of that environment
//   remove   --env <env>      remove the connector entry (re-installable with rollback)
//   status                    report and verify both environments
//
// Every operation runs under a lock, checks that the connector entries still
// match the ledger (drift detection), verifies release checkouts against the
// trusted ledger metadata, and leaves every other configuration entry intact.
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryForDeployment, readConfig, restoreConfig, sameEntry, unpreservableValues, writeConfig, defaultConfigPath } from './config-store.mjs';
import { ENVIRONMENT_NAMES, ENVIRONMENTS, resolveTarget } from './environments.mjs';
import { DeployError } from './errors.mjs';
import { readLedger, releaseKey, trustedRelease, writeLedger } from './ledger.mjs';
import { withLock } from './lock.mjs';
import { checkNode, defaultBuild, prepareRelease, resolveCommit, verifyRelease } from './release.mjs';

export const DEFAULT_SOURCE = fileURLToPath(new URL('..', import.meta.url));
export const defaultRoot = () => join(homedir(), '.agent-workspace');

const inside = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * Normalizes every filesystem option to an absolute path before use or
 * persistence (S2-05). The Node path is made absolute but symlinks are kept,
 * so a stable path such as /opt/homebrew/opt/node@22/bin/node survives
 * upgrades. Bare command names are rejected: Claude Desktop does not resolve
 * them through the user's shell PATH.
 */
function context(opts = {}) {
  const root = resolve(opts.root ?? defaultRoot());
  const configPath = resolve(opts.configPath ?? defaultConfigPath());
  const source = resolve(opts.source ?? DEFAULT_SOURCE);
  const rawNode = opts.node ?? process.execPath;
  if (typeof rawNode !== 'string' || !rawNode.includes('/')) throw new DeployError('deploy.errors.nodePath', { node: String(rawNode) });
  if (inside(root, source) || inside(source, root)) throw new DeployError('deploy.errors.rootOverlapsSource', { root, source });
  return {
    root,
    configPath,
    source,
    node: resolve(rawNode),
    build: opts.build ?? defaultBuild,
    now: opts.now ?? (() => new Date().toISOString()),
    hooks: opts.hooks ?? {}
  };
}

function releaseRecord(ctx, { env, connector, commit, facts, nodeVersion }) {
  return {
    kind: 'release',
    environment: env,
    connector,
    commit,
    version: facts.version,
    directory: facts.dir,
    server: join(facts.dir, 'server.mjs'),
    node: ctx.node,
    nodeVersion,
    bundleSha256: facts.bundleSha256,
    manifestDigest: facts.manifest.digest,
    installedAt: ctx.now()
  };
}

const describe = record => (record ? (record.kind === 'unmanaged' ? 'unmanaged' : record.commit) : null);

/** Writes config then ledger; if the ledger write fails, restores the config. */
async function commitChange(ctx, snapshot, config, ledger) {
  const { backup, written } = await writeConfig(ctx.configPath, config, snapshot, ctx.hooks);
  try {
    await (ctx.hooks.writeLedger ?? writeLedger)(ctx.root, ledger);
  } catch {
    const restored = await restoreConfig(ctx.configPath, snapshot, written);
    throw new DeployError(restored ? 'deploy.errors.ledgerWriteFailed' : 'deploy.errors.ledgerWriteFailedNoRestore');
  }
  return backup;
}

function assertMatchesLedger(config, connector, current) {
  const existing = config.mcpServers[connector];
  if (current ? !sameEntry(existing, entryForDeployment(current)) : existing !== undefined) {
    throw new DeployError('deploy.errors.drift', { connector });
  }
}

/**
 * Builds or verifies the release. A freshly built release is recorded as
 * trusted only after it passed verification and, when `expected` is given
 * (promotion), matched the approved staging metadata (S3-02). It is recorded
 * immediately, so a later failure (drift, unmanaged entry) does not leave an
 * unverifiable directory behind.
 */
async function obtainRelease(ctx, ledger, env, commit, expected = null) {
  const trusted = trustedRelease(ledger, env, commit);
  const facts = await prepareRelease({ root: ctx.root, env, commit, source: ctx.source, node: ctx.node, build: ctx.build, trusted, expected });
  if (facts.fresh && !trusted) {
    ledger.releases[releaseKey(env, commit)] = {
      environment: env, commit, version: facts.version, directory: facts.dir,
      bundleSha256: facts.bundleSha256, manifest: facts.manifest, builtAt: ctx.now()
    };
    await writeLedger(ctx.root, ledger);
  }
  return facts;
}

async function switchTo(ctx, ledger, { env, connector }, next, { adoptExisting = false, action, alsoMatch = [] }) {
  const snapshot = await readConfig(ctx.configPath);
  for (const { connector: other, record } of alsoMatch) assertMatchesLedger(snapshot.config, other, record);
  const state = ledger.environments[env];
  const existing = snapshot.config.mcpServers[connector];
  let previous = state.current;
  if (previous) {
    assertMatchesLedger(snapshot.config, connector, previous);
  } else if (existing !== undefined) {
    if (!adoptExisting) throw new DeployError('deploy.errors.unmanagedEntry', { connector });
    previous = { kind: 'unmanaged', environment: env, connector, entry: existing, adoptedAt: ctx.now() };
  }
  if (previous?.kind === 'release' && previous.commit === next.commit && sameEntry(entryForDeployment(previous), entryForDeployment(next))) {
    return { changed: false, deployment: previous };
  }
  snapshot.config.mcpServers[connector] = entryForDeployment(next);
  if (previous) state.history.push(previous);
  state.current = next;
  ledger.log.push({ at: ctx.now(), action, environment: env, connector, from: describe(previous), to: describe(next) });
  const backup = await commitChange(ctx, snapshot, snapshot.config, ledger);
  return { changed: true, deployment: next, previous, backup };
}

export async function stage(opts = {}) {
  const ctx = context(opts);
  const target = resolveTarget({ env: 'staging' });
  return withLock(ctx.root, async () => {
    const commit = await resolveCommit(ctx.source, opts.commit);
    const nodeVersion = await checkNode(ctx.node);
    const ledger = await readLedger(ctx.root);
    const facts = await obtainRelease(ctx, ledger, target.env, commit);
    const record = releaseRecord(ctx, { ...target, commit, facts, nodeVersion });
    return switchTo(ctx, ledger, target, record, { adoptExisting: opts.adoptExisting, action: 'stage' });
  });
}

export async function promote(opts = {}) {
  const ctx = context(opts);
  const target = resolveTarget({ env: 'production' });
  const staging = resolveTarget({ env: 'staging' });
  return withLock(ctx.root, async () => {
    const commit = await resolveCommit(ctx.source, opts.commit);
    const ledger = await readLedger(ctx.root);
    const staged = ledger.environments.staging.current;
    if (staged?.kind !== 'release' || staged.commit !== commit) throw new DeployError('deploy.errors.promotionNotStaged', { commit });
    // The staged deployment must still be what staging actually runs (S2-04)
    // and must still verify against its trusted metadata (S2-01, S2-06).
    assertMatchesLedger((await readConfig(ctx.configPath)).config, staging.connector, staged);
    const stagedTrusted = trustedRelease(ledger, 'staging', commit);
    const stagedFacts = await verifyRelease(staged.directory, stagedTrusted, { node: staged.node });
    if (stagedFacts.problems.length) throw new DeployError('deploy.errors.stagingInvalid', { problems: stagedFacts.problems.join(', ') });
    const nodeVersion = await checkNode(ctx.node);
    // The production build must match the approved staging metadata before it
    // is placed or recorded; a rejected build leaves no trace (S3-02).
    const expected = { bundleSha256: stagedTrusted.bundleSha256, manifestDigest: stagedTrusted.manifest.digest };
    const facts = await obtainRelease(ctx, ledger, target.env, commit, expected);
    if (facts.bundleSha256 !== expected.bundleSha256 || facts.manifest.digest !== expected.manifestDigest) throw new DeployError('deploy.errors.bundleMismatch', { commit });
    const record = releaseRecord(ctx, { ...target, commit, facts, nodeVersion });
    return switchTo(ctx, ledger, target, record, {
      adoptExisting: opts.adoptExisting,
      action: 'promote',
      alsoMatch: [{ connector: staging.connector, record: staged }]
    });
  });
}

export async function rollback(opts = {}) {
  const ctx = context(opts);
  const target = resolveTarget({ env: opts.env, connector: opts.connector });
  return withLock(ctx.root, async () => {
    const ledger = await readLedger(ctx.root);
    const state = ledger.environments[target.env];
    const restore = state.history.at(-1);
    if (!restore) throw new DeployError('deploy.errors.noRollbackTarget', { env: target.env });
    // A mutable, unmanaged entry is never restored implicitly.
    if (restore.kind === 'unmanaged' && !opts.allowUnmanaged) throw new DeployError('deploy.errors.unmanagedRollback', { env: target.env });
    const snapshot = await readConfig(ctx.configPath);
    assertMatchesLedger(snapshot.config, target.connector, state.current);
    if (restore.kind === 'release') {
      const trusted = trustedRelease(ledger, target.env, restore.commit);
      const facts = await verifyRelease(restore.directory, trusted, { node: restore.node });
      if (facts.problems.length) throw new DeployError('deploy.errors.rollbackTargetInvalid', { problems: facts.problems.join(', ') });
      await checkNode(restore.node);
    }
    snapshot.config.mcpServers[target.connector] = entryForDeployment(restore);
    const retired = state.current;
    state.history.pop();
    state.current = restore;
    ledger.log.push({ at: ctx.now(), action: 'rollback', environment: target.env, connector: target.connector, from: describe(retired), to: describe(restore) });
    const backup = await commitChange(ctx, snapshot, snapshot.config, ledger);
    return { changed: true, deployment: restore, previous: retired, backup };
  });
}

export async function remove(opts = {}) {
  const ctx = context(opts);
  const target = resolveTarget({ env: opts.env, connector: opts.connector });
  return withLock(ctx.root, async () => {
    const ledger = await readLedger(ctx.root);
    const state = ledger.environments[target.env];
    if (!state.current) throw new DeployError('deploy.errors.notInstalled', { env: target.env });
    const snapshot = await readConfig(ctx.configPath);
    assertMatchesLedger(snapshot.config, target.connector, state.current);
    delete snapshot.config.mcpServers[target.connector];
    const retired = state.current;
    state.history.push(retired);
    state.current = null;
    ledger.log.push({ at: ctx.now(), action: 'remove', environment: target.env, connector: target.connector, from: describe(retired), to: null });
    const backup = await commitChange(ctx, snapshot, snapshot.config, ledger);
    return { changed: true, deployment: null, previous: retired, backup };
  });
}

export async function status(opts = {}) {
  const ctx = context(opts);
  const ledger = await readLedger(ctx.root);
  const { text, config } = await readConfig(ctx.configPath);
  const unpreservable = text === undefined ? [] : unpreservableValues(text);
  const out = { configPreservable: unpreservable.length === 0, unpreservablePaths: unpreservable.map(x => x.path) };
  for (const env of ENVIRONMENT_NAMES) {
    const { connector } = ENVIRONMENTS[env];
    const state = ledger.environments[env];
    const existing = config.mcpServers[connector];
    const current = state.current;
    const configMatches = current ? sameEntry(existing, entryForDeployment(current)) : existing === undefined;
    let problems = [];
    if (current?.kind === 'release') {
      try {
        const trusted = trustedRelease(ledger, env, current.commit);
        problems = (await verifyRelease(current.directory, trusted, { node: current.node })).problems;
      } catch (e) {
        if (!(e instanceof DeployError)) throw e;
        problems = [e.key === 'deploy.errors.noManifest' ? 'no-manifest' : 'inconsistent-records'];
      }
    }
    out[env] = {
      connector,
      current,
      configMatches,
      unmanagedEntryPresent: !current && existing !== undefined,
      problems,
      rollbackTarget: describe(state.history.at(-1) ?? null)
    };
  }
  return out;
}
