// Deployment ledger: the trusted record of what each environment runs, the
// approved deployments it can roll back to, and every release checkout this
// tool built (the release registry). Stored outside the repository, mode 0600.
//
// Trust boundary (ADR-003): the ledger is the reference against which release
// directories are verified. It holds, per release, the source manifest
// derived from the trusted commit and the UI bundle hash. It is protected only
// by file permissions; anyone able to rewrite the ledger as this user can
// defeat the checks. No custom cryptography is used.
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ENVIRONMENT_NAMES } from './environments.mjs';
import { DeployError } from './errors.mjs';

export const LEDGER_FILE = 'deployments.json';

export function emptyLedger() {
  return {
    schema: 1,
    environments: Object.fromEntries(ENVIRONMENT_NAMES.map(e => [e, { current: null, history: [] }])),
    releases: {},
    log: []
  };
}

export const releaseKey = (env, commit) => `${env}/${commit}`;

/** Canonical SHA-256 of a manifest's files (sorted path, mode, content hash). */
export function manifestDigest(files) {
  const entries = Object.keys(files).sort().map(path => [path, files[path].mode, files[path].sha256]);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export async function readLedger(root) {
  let text;
  try { text = await readFile(join(root, LEDGER_FILE), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return emptyLedger();
    throw e;
  }
  let ledger;
  try { ledger = JSON.parse(text); } catch { throw new DeployError('deploy.errors.ledgerInvalid'); }
  if (ledger?.schema !== 1 || typeof ledger.environments !== 'object' || !Array.isArray(ledger.log)) {
    throw new DeployError('deploy.errors.ledgerInvalid');
  }
  for (const e of ENVIRONMENT_NAMES) {
    const env = ledger.environments[e] ?? { current: null, history: [] };
    if (!Array.isArray(env.history)) throw new DeployError('deploy.errors.ledgerInvalid');
    ledger.environments[e] = env;
  }
  if (ledger.releases === undefined) ledger.releases = {};
  if (!ledger.releases || typeof ledger.releases !== 'object' || Array.isArray(ledger.releases)) {
    throw new DeployError('deploy.errors.ledgerInvalid');
  }
  return ledger;
}

/**
 * Trusted metadata for the release of `commit` in `env`: the registry entry
 * (with its source manifest) plus every current/history record of that
 * release, which must all agree. Returns null when nothing is recorded; throws
 * when a record exists without a valid manifest (S3-01) or records disagree.
 */
export function trustedRelease(ledger, env, commit) {
  const registered = ledger.releases[releaseKey(env, commit)];
  const state = ledger.environments[env];
  const records = [state.current, ...state.history].filter(r => r?.kind === 'release' && r.commit === commit);
  if (!registered && records.length === 0) return null;
  const manifest = registered?.manifest;
  if (!manifest || typeof manifest.digest !== 'string' || !manifest.files || typeof manifest.files !== 'object') {
    throw new DeployError('deploy.errors.noManifest', { env, commit });
  }
  const consistent = registered.commit === commit
    && typeof registered.bundleSha256 === 'string' && registered.bundleSha256.length === 64
    && manifestDigest(manifest.files) === manifest.digest
    && records.every(r => r.bundleSha256 === registered.bundleSha256 && r.directory === registered.directory && r.manifestDigest === manifest.digest);
  if (!consistent) throw new DeployError('deploy.errors.inconsistentRecords', { env, commit });
  return { commit, bundleSha256: registered.bundleSha256, directory: registered.directory, version: registered.version ?? null, manifest };
}

export async function writeLedger(root, ledger) {
  const file = join(root, LEDGER_FILE);
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  await rename(temp, file);
}
