// Shared helpers of the knowledge tests: temporary directories, graph
// fixtures, a stub Graphify CLI and a temporary workspace registry. Nothing
// here touches the real home directory, projects or ~/.agent-workspace.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistry } from '../../../workspace/registry.mjs';

export const FIXTURES = new URL('.', import.meta.url).pathname;
export const fixtureText = name => readFileSync(join(FIXTURES, name), 'utf8');
export const fixtureJson = name => JSON.parse(fixtureText(name));

/** Canonical temporary directory (macOS tmpdir is behind a symbolic link). */
export const tempDir = prefix => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** Writes graphify-out/graph.json (a fixture name, an object or raw text) below root. */
export function writeGraph(root, graph, { report = null, manifest = null } = {}) {
  const out = join(root, 'graphify-out');
  mkdirSync(out, { recursive: true });
  const text = typeof graph === 'string' && graph.endsWith('.json') ? fixtureText(graph) : typeof graph === 'string' ? graph : JSON.stringify(graph);
  writeFileSync(join(out, 'graph.json'), text);
  if (report !== null) writeFileSync(join(out, 'GRAPH_REPORT.md'), report);
  if (manifest !== null) writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest));
  return join(out, 'graph.json');
}

/**
 * A stub Graphify executable (a Node script run through its absolute
 * interpreter path, so it works with the minimal PATH). Every invocation
 * appends { args, cwd, env, pid } to `log` (JSON lines).
 * Modes: ok (touches graph.json), fail (exit 3), sleep (waits), stubborn
 * (ignores SIGTERM), noversion (--version fails).
 */
export function makeStub(dir, { mode = 'ok', log, sleepMs = 30_000, delayMs = 0 } = {}) {
  const file = join(dir, `graphify-${mode}`);
  const script = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env, pid: process.pid }) + '\\n');
const mode = ${JSON.stringify(mode)};
if (args[0] === '--version') {
  if (mode === 'noversion') process.exit(2);
  console.log('graphify 0.9.69');
  process.exit(0);
}
if (mode === 'fail') process.exit(3);
if (mode === 'sleep' || mode === 'stubborn') {
  if (mode === 'stubborn') process.on('SIGTERM', () => {});
  setTimeout(() => process.exit(0), ${sleepMs});
} else {
  setTimeout(() => {
    const graph = path.join(args[1], 'graphify-out', 'graph.json');
    const now = new Date();
    fs.utimesSync(graph, now, now);
    process.exit(0);
  }, ${delayMs});
}
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

export const readLog = log => {
  try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
};

/**
 * A temporary home with three projects and a vault, plus a registry:
 *   alpha  Projects/alpha  graphify on, graph with communities, vault Vaults/alpha
 *   beta   Projects/beta   graphify off, graph present
 *   gamma  Projects/gamma  graphify on, no graph, no vault
 */
export function setupWorkspace({ vaultWriteFolder = 'Agent Workspace', extraProjects = [] } = {}) {
  const base = tempDir('aw-knowledge-');
  const home = join(base, 'home');
  const root = join(base, 'workspace');
  const paths = {
    base, home, root,
    alpha: join(home, 'Projects/alpha'),
    beta: join(home, 'Projects/beta'),
    gamma: join(home, 'Projects/gamma'),
    vault: join(home, 'Vaults/alpha')
  };
  for (const p of [paths.alpha, paths.beta, paths.gamma, paths.vault, join(root, 'config')]) mkdirSync(p, { recursive: true });
  writeGraph(paths.alpha, 'graph-communities.json', {
    report: fixtureText('GRAPH_REPORT.md').replaceAll('__ROOT__', paths.alpha).replaceAll('__HOME__', home)
  });
  writeGraph(paths.beta, 'graph-raw.json');
  writeFileSync(join(paths.vault, 'Welcome.md'), '---\ntitle: Welcome page\ntags: [intro, guide]\n---\n# Ignored heading\nSee [[Second note|the second]] and #inline-tag.\n');
  writeFileSync(join(paths.vault, 'Second note.md'), '# Second note\nBack to [Welcome](Welcome.md). Graph caching notes.\n');
  const config = {
    schema: 1,
    projects: [
      { id: 'alpha', label: 'Alpha', roots: ['Projects/alpha'], knowledge: { graphify: true, vault: 'Vaults/alpha', vaultWriteFolder } },
      { id: 'beta', label: 'Beta', roots: ['Projects/beta'], knowledge: { graphify: false } },
      { id: 'gamma', label: 'Gamma', roots: ['Projects/gamma'] },
      ...extraProjects
    ],
    preferences: { defaultProject: 'alpha' }
  };
  writeFileSync(join(root, 'config', 'workspace.json'), JSON.stringify(config));
  const registry = createRegistry({ root, home });
  return { ...paths, registry, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}
