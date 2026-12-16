// Release checkouts: <root>/<environment>/<40-hex commit>/, each an
// independent copy of one commit with its own node_modules and UI bundle.
//
// Integrity (S3-01): a release directory is never its own source of trust.
// - The expected source manifest (path, mode, SHA-256 of every tracked file)
//   is derived from the selected commit in the trusted source repository and
//   stored in the deployment ledger.
// - Releases are built in a fresh temporary clone; its .git directory is
//   removed before the release is moved into place.
// - Verification reads the release files directly and compares them with the
//   trusted manifest and bundle hash. Git is never run inside a release.
//
// Dependencies (S3-03): `npm ls --omit=dev --all` checks the installed
// production tree, including transitive packages; every package imported by
// the server's module graph must resolve to an existing file; the connector's
// Node binary must satisfy the release's engines range. These are
// availability checks, not a cryptographic verification of every dependency
// file. Freshly built releases also pass a bounded module-load test after
// their integrity checks; existing releases are never executed.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DeployError } from './errors.mjs';
import { git } from './git.mjs';
import { manifestDigest } from './ledger.mjs';

const exec = promisify(execFile);
const SHA = /^[0-9a-f]{40}$/;
const MODES = new Set(['100644', '100755', '120000']);
const IGNORED_NAMES = new Set(['.DS_Store']);
const exists = p => access(p).then(() => true, () => false);
const sha256 = data => createHash('sha256').update(data).digest('hex');
const inside = (root, p) => { const r = relative(root, p); return r !== '' && !r.startsWith('..') && !isAbsolute(r); };

export function releaseDir(root, env, commit) {
  if (!SHA.test(commit)) throw new DeployError('deploy.errors.badCommit', { commit });
  return join(root, env, commit);
}

export async function resolveCommit(source, ref) {
  if (typeof ref !== 'string' || !/^[\w./-]{1,200}$/.test(ref) || ref.startsWith('-')) {
    throw new DeployError('deploy.errors.badCommit', { commit: String(ref) });
  }
  try {
    const sha = (await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: source })).trim();
    if (SHA.test(sha)) return sha;
  } catch {}
  throw new DeployError('deploy.errors.unknownCommit', { commit: ref });
}

/** Ensures the Node binary used by the connector is Node.js 22. */
export async function checkNode(node) {
  let version;
  try { version = (await exec(node, ['--version'], { timeout: 10000, encoding: 'utf8' })).stdout.trim(); } catch {
    throw new DeployError('deploy.errors.nodeMissing', { node });
  }
  if (!/^v22\.\d+\.\d+$/.test(version)) throw new DeployError('deploy.errors.nodeVersion', { node, version });
  return version;
}

/**
 * Minimal check for the engines form used by this project: ">=A[.B[.C]] <D".
 * Returns true/false, or null when the range has another form (fails closed).
 */
export function satisfiesEngines(version, range) {
  if (range === null || range === undefined) return true;
  const m = /^\s*>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?\s+<\s*(\d+)\s*$/.exec(range);
  const v = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m || !v) return null;
  const cur = v.slice(1, 4).map(Number);
  const min = [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  for (let i = 0; i < 3; i++) { if (cur[i] > min[i]) break; if (cur[i] < min[i]) return false; }
  return cur[0] < Number(m[4]);
}

// ---------------------------------------------------------------- manifest

/** Expected source files of `commit`, read from the trusted source repository. */
export async function sourceManifest(source, commit) {
  const listing = await git(['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: source });
  const files = {};
  for (const line of listing.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    const path = line.slice(tab + 1);
    if (type !== 'blob' || !MODES.has(mode)) throw new DeployError('deploy.errors.manifestUnsupported', { path });
    const content = await git(['cat-file', 'blob', oid], { cwd: source, encoding: 'buffer' });
    if (mode === '120000') {
      const target = content.toString('utf8');
      if (isAbsolute(target) || !inside('/r', resolve('/r', dirname(path), target))) throw new DeployError('deploy.errors.manifestUnsupported', { path });
    }
    files[path] = { mode, sha256: sha256(content) };
  }
  return { files, digest: manifestDigest(files) };
}

const usesBuild = manifest => Object.hasOwn(manifest.files, 'build.mjs');
/** The UI file a release serves: the built bundle, or the v0.1.0 static page. */
export const bundleRelPath = manifest => (usesBuild(manifest) ? 'dist/monitor.html' : 'monitor.html');

/** Compares the release tree with the manifest by reading files directly. */
async function treeProblems(dir, manifest, allowModules) {
  const problems = new Set();
  const details = [];
  const note = (code, path) => { problems.add(code); if (details.length < 5) details.push(`${code} ${path}`); };
  const seen = new Set();
  const allowDist = usesBuild(manifest);

  async function checkDist(abs, st) {
    if (!st.isDirectory() || st.isSymbolicLink()) { note('unsafe-symlink', 'dist'); return; }
    for (const name of await readdir(abs)) {
      const child = await lstat(join(abs, name));
      if ((name === 'monitor.html' || IGNORED_NAMES.has(name)) && child.isFile()) continue;
      note(child.isSymbolicLink() ? 'unsafe-symlink' : 'unexpected-file', `dist/${name}`);
    }
  }

  async function visit(abs, rel) {
    for (const name of await readdir(abs)) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = join(abs, name);
      const st = await lstat(childAbs);
      if (!rel && name === 'node_modules' && allowModules) {
        if (!st.isDirectory()) note('unsafe-symlink', childRel);
        continue; // availability checked by the dependency verification
      }
      if (!rel && name === 'dist' && allowDist) { await checkDist(childAbs, st); continue; }
      if (IGNORED_NAMES.has(name) && st.isFile()) continue;
      const expected = manifest.files[childRel];
      if (st.isDirectory()) { await visit(childAbs, childRel); continue; }
      if (!expected) { note(st.isSymbolicLink() ? 'unsafe-symlink' : 'unexpected-file', childRel); continue; }
      seen.add(childRel);
      if (expected.mode === '120000') {
        if (!st.isSymbolicLink()) { note('source-modified', childRel); continue; }
        const target = await readlink(childAbs);
        if (sha256(target) !== expected.sha256 || isAbsolute(target) || !inside(dir, resolve(dirname(childAbs), target))) note('unsafe-symlink', childRel);
        continue;
      }
      if (st.isSymbolicLink()) { note('unsafe-symlink', childRel); continue; }
      if (!st.isFile()) { note('unexpected-file', childRel); continue; }
      if (((st.mode & 0o111) !== 0) !== (expected.mode === '100755')) note('mode-changed', childRel);
      if (sha256(await readFile(childAbs)) !== expected.sha256) note('source-modified', childRel);
    }
  }

  await visit(dir, '');
  for (const path of Object.keys(manifest.files)) if (!seen.has(path)) note('source-missing', path);
  return { problems: [...problems], details };
}

// ------------------------------------------------------------ dependencies

const IMPORT_RE = /(?:^|[;\s])(?:import|export)\s*(?:[^'"`;]*?\sfrom\s*)?['"]([^'"\n]+)['"]/g;

/** Bare specifiers imported by the server's first-party module graph. */
export async function runtimeSpecifiers(dir) {
  const bare = new Set();
  const seen = new Set();
  const queue = ['server.mjs'];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    let text;
    try { text = await readFile(join(dir, rel), 'utf8'); } catch { continue; }
    for (const [, spec] of text.matchAll(IMPORT_RE)) {
      if (spec.startsWith('.')) {
        const next = relative(dir, resolve(dir, dirname(rel), spec));
        if (!next.startsWith('..') && !isAbsolute(next)) queue.push(next.split(sep).join('/'));
      } else if (!isBuiltin(spec)) {
        bare.add(spec);
      }
    }
  }
  return [...bare].sort();
}

// Runs in the release directory with the connector's Node binary. It only
// resolves specifiers and checks that the resolved files exist.
const RUNTIME_PROBE = `
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const missing = [];
for (const spec of JSON.parse(process.env.AW_SPECIFIERS)) {
  try {
    const url = import.meta.resolve(spec);
    if (url.startsWith('file:') && !statSync(fileURLToPath(url)).isFile()) missing.push(spec);
  } catch { missing.push(spec); }
}
process.stdout.write(JSON.stringify({ version: process.version, engines: pkg.engines?.node ?? null, missing }));
`;

async function runtimeProblems(dir, node, pkg) {
  const specifiers = [...new Set([...Object.keys(pkg.dependencies ?? {}), ...(await runtimeSpecifiers(dir))])];
  let report;
  try {
    const { stdout } = await exec(node, ['--input-type=module', '-e', RUNTIME_PROBE], {
      cwd: dir, timeout: 20000, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', AW_SPECIFIERS: JSON.stringify(specifiers) }
    });
    report = JSON.parse(stdout);
  } catch {
    return ['node-unavailable'];
  }
  const problems = [];
  const ok = satisfiesEngines(report.version, report.engines);
  if (ok === null) problems.push('engines-unsupported');
  else if (!ok) problems.push('node-incompatible');
  if (report.missing.length) problems.push('dependencies-missing');
  if (Object.keys(pkg.dependencies ?? {}).length) {
    try {
      await exec(join(dirname(node), 'npm'), ['ls', '--omit=dev', '--all', '--json'], {
        cwd: dir, timeout: 60000, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ''}`, npm_config_update_notifier: 'false' }
      });
    } catch (e) {
      problems.push(e.code === 'ENOENT' ? 'npm-unavailable' : 'dependencies-invalid');
    }
  }
  return problems;
}

/**
 * Bounded module-load test, only for releases this tool has just built and
 * verified: imports server.mjs (which loads its whole module graph) with no
 * stdin and an empty HOME. It neither starts the MCP server nor reads any
 * project.
 */
async function startupProblems(dir, node) {
  const home = await mkdtemp(join(tmpdir(), 'aw-smoke-'));
  try {
    const run = exec(node, ['--input-type=module', '-e', 'await import(process.env.AW_ENTRY)'], {
      cwd: dir, timeout: 20000, encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, AW_ENTRY: pathToFileURL(join(dir, 'server.mjs')).href }
    });
    run.child.stdin.end();
    await run;
    return [];
  } catch {
    return ['startup-failed'];
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ verification

/**
 * Verifies `dir` against trusted metadata `{ manifest, bundleSha256 }` without
 * running git or any release code. `node` enables the runtime checks;
 * `startup` adds the module-load test (fresh builds only).
 */
export async function verifyRelease(dir, trusted, { node, startup = false } = {}) {
  const facts = { dir, version: null, bundleSha256: null, problems: [], details: [] };
  let st;
  try { st = await lstat(dir); } catch { return { ...facts, problems: ['missing'] }; }
  if (!st.isDirectory()) return { ...facts, problems: ['unsafe-symlink'] };
  if (!trusted?.manifest?.files || manifestDigest(trusted.manifest.files) !== trusted.manifest.digest) return { ...facts, problems: ['manifest-invalid'] };
  let pkg = null;
  try { pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')); } catch {}
  const tree = await treeProblems(dir, trusted.manifest, Object.keys(pkg?.dependencies ?? {}).length > 0);
  const problems = [...tree.problems];
  facts.details = tree.details;
  facts.version = pkg?.version ?? null;
  try {
    facts.bundleSha256 = sha256(await readFile(join(dir, bundleRelPath(trusted.manifest))));
    if (trusted.bundleSha256 && facts.bundleSha256 !== trusted.bundleSha256) problems.push('bundle-changed');
  } catch { problems.push('no-bundle'); }
  // Runtime checks only on a tree that matches the trusted manifest.
  if (!problems.length && node && pkg) problems.push(...(await runtimeProblems(dir, node, pkg)));
  if (!problems.length && node && startup) problems.push(...(await startupProblems(dir, node)));
  return { ...facts, problems };
}

/**
 * Default build: `npm ci --ignore-scripts` when a lockfile exists, then
 * `node build.mjs` when present. Older commits without either (v0.1.0) need no
 * build. Uses the npm next to the selected Node binary.
 */
export async function defaultBuild(dir, { node }) {
  const env = { ...process.env, PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ''}`, npm_config_update_notifier: 'false' };
  if (await exists(join(dir, 'package-lock.json'))) {
    await exec('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, env, timeout: 15 * 60000, maxBuffer: 64 * 1024 * 1024 });
  }
  if (await exists(join(dir, 'build.mjs'))) {
    await exec(node, ['build.mjs'], { cwd: dir, env, timeout: 5 * 60000 });
  }
}

const sameReference = (a, b) => a.bundleSha256 === b.bundleSha256 && a.manifestDigest === b.manifestDigest;

/**
 * Returns a verified release for `commit` in `env`.
 *
 * - Existing directory: accepted only with trusted metadata and only if it
 *   verifies against it; never re-approved (S2-01, S3-01).
 * - Missing directory: the manifest is derived from the trusted source, the
 *   release is built in a temporary clone, its .git is removed, it is verified
 *   (including the module-load test) and compared with the trusted record or
 *   the `expected` reference (approved staging metadata) BEFORE it is moved
 *   into place. A rejected build is deleted and never recorded (S3-02).
 */
export async function prepareRelease({ root, env, commit, source, node, build = defaultBuild, trusted = null, expected = null }) {
  const dir = releaseDir(root, env, commit);
  if (trusted && trusted.directory !== dir) throw new DeployError('deploy.errors.inconsistentRecords', { env, commit });
  if (await exists(dir)) {
    if (!trusted) throw new DeployError('deploy.errors.releaseUntrusted', { dir });
    const facts = await verifyRelease(dir, trusted, { node });
    if (facts.problems.length) throw new DeployError('deploy.errors.releaseInvalid', { dir, problems: facts.problems.join(', ') });
    if (expected && !sameReference({ bundleSha256: trusted.bundleSha256, manifestDigest: trusted.manifest.digest }, expected)) {
      throw new DeployError('deploy.errors.bundleMismatch', { commit });
    }
    return { ...facts, manifest: trusted.manifest, fresh: false };
  }
  const manifest = await sourceManifest(source, commit);
  if (trusted && manifest.digest !== trusted.manifest.digest) throw new DeployError('deploy.errors.inconsistentRecords', { env, commit });
  await mkdir(join(root, env), { recursive: true, mode: 0o700 });
  const temp = join(root, env, `.tmp-${commit}-${process.pid}`);
  await rm(temp, { recursive: true, force: true });
  try {
    await git(['clone', '--quiet', '--no-hardlinks', '--no-checkout', '--', source, temp]);
    await git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit], { cwd: temp });
    await rm(join(temp, '.git'), { recursive: true, force: true });
    await build(temp, { node, env, commit });
    const facts = await verifyRelease(temp, { manifest, bundleSha256: null }, { node, startup: true });
    if (facts.problems.length) throw new DeployError('deploy.errors.buildInvalid', { commit, problems: facts.problems.join(', ') });
    if (trusted && facts.bundleSha256 !== trusted.bundleSha256) throw new DeployError('deploy.errors.rebuildMismatch', { commit });
    if (expected && !sameReference({ bundleSha256: facts.bundleSha256, manifestDigest: manifest.digest }, expected)) {
      throw new DeployError('deploy.errors.bundleMismatch', { commit });
    }
    await rename(temp, dir);
    return { ...facts, dir, manifest, fresh: true };
  } catch (e) {
    await rm(temp, { recursive: true, force: true });
    if (e instanceof DeployError) throw e;
    throw new DeployError('deploy.errors.buildFailed', { commit });
  }
}
