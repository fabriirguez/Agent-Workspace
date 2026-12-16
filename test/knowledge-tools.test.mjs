import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from './helpers.mjs';
import { strings } from '../i18n/en.mjs';
import { knowledgeStates, knowledgeTools } from '../tools/knowledge.mjs';
import { KNOWLEDGE_REFRESH_TOOL, KNOWLEDGE_TOOL, KnowledgeOutput, KnowledgeRefreshOutput, VAULT_SAVE_TOOL, VAULT_TOOL, VaultOutput, VaultSaveOutput } from '../shared/knowledge-contract.mjs';
import { Provider } from '../shared/integrations-contract.mjs';
import { makeStub, readLog, setupWorkspace, tempDir } from './fixtures/knowledge/helpers.mjs';

const TOOLS = [KNOWLEDGE_TOOL, VAULT_TOOL, KNOWLEDGE_REFRESH_TOOL, VAULT_SAVE_TOOL];
const E = strings.knowledge.errors;

/** Workspace + stub Graphify + connected client. */
async function open(options = {}) {
  const ws = setupWorkspace(options.workspace);
  const bin = join(ws.base, 'bin');
  mkdirSync(bin);
  const log = join(ws.base, 'graphify.log');
  const stub = options.noGraphify ? null : makeStub(bin, { log, ...options.stub });
  if (stub) execFileSync(stub, ['--version']); // warm the new executable (macOS first-run checks)
  const knowledge = {
    env: { LANG: 'en_US.UTF-8', ANTHROPIC_API_KEY: 'sk-ant-secret' },
    graphifyCandidates: stub ? [stub] : [join(bin, 'none')],
    obsidianAppPath: join(ws.base, 'Obsidian.app'),
    ...options.knowledge
  };
  const connection = await connect({ toolModules: [knowledgeTools], registry: ws.registry, toolDeps: { knowledge }, readUi: async () => 'x' });
  const call = async (name, args) => connection.client.callTool({ name, arguments: args });
  return { ws, log, stub, call, ...connection, close: async () => { await connection.close(); ws.cleanup(); } };
}

/** No absolute temporary path and no home directory in any output. */
const noPaths = (ws, value) => {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(ws.base), 'no temporary path');
  assert.ok(!text.includes('/private/'), 'no absolute path');
  assert.ok(!/"\/(Users|home|var|tmp)\//.test(text), 'no absolute path value');
};

test('tools: registered with strict schemas, read-only annotations and app-only visibility', async () => {
  const s = await open();
  try {
    const { tools } = await s.client.listTools();
    for (const name of TOOLS) assert.ok(tools.find(t => t.name === name), name);
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    for (const name of [KNOWLEDGE_TOOL, VAULT_TOOL]) {
      assert.deepEqual(byName[name].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      assert.equal(byName[name]._meta?.ui?.visibility, undefined, `${name} is visible to the model`);
    }
    for (const name of [KNOWLEDGE_REFRESH_TOOL, VAULT_SAVE_TOOL]) {
      assert.deepEqual(byName[name]._meta.ui.visibility, ['app'], `${name} is app-only`);
      assert.deepEqual(byName[name].annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    }
    for (const name of TOOLS) {
      assert.equal(byName[name].inputSchema.additionalProperties, false);
      assert.equal(byName[name].outputSchema.additionalProperties, false);
      assert.match(byName[name].description, /^[\x20-\x7E]+$/, 'plain ASCII descriptions');
    }
    assert.equal(byName[KNOWLEDGE_TOOL].description, strings.knowledge.mcp.knowledgeDescription);
    assert.equal(byName[KNOWLEDGE_TOOL].inputSchema.properties.limit.maximum, 200);
    assert.equal(byName[KNOWLEDGE_TOOL].inputSchema.properties.view.description, strings.knowledge.args.view);
    assert.equal(byName[VAULT_TOOL].inputSchema.properties.limit.maximum, 100);
    assert.ok(!('path' in byName[VAULT_SAVE_TOOL].inputSchema.properties), 'the save target is never a tool input');
  } finally { await s.close(); }
});

test('workspace_knowledge: validated graph views for the active project, no absolute paths', async () => {
  const s = await open();
  try {
    const r = await s.call(KNOWLEDGE_TOOL, {});
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    const out = r.structuredContent;
    assert.ok(KnowledgeOutput.safeParse(out).success);
    assert.deepEqual(JSON.parse(r.content[0].text), out);
    assert.equal(out.project, 'alpha', 'the registry default project');
    assert.equal(out.projectLabel, 'Alpha');
    assert.deepEqual(out.app, { name: 'agent-workspace', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version });
    assert.equal(out.view, 'summary');
    assert.deepEqual({ ...out.graph, builtAt: null, ageHours: null }, {
      state: 'available', generator: 'graphify', version: '0.9.69', builtAt: null, ageHours: null, stale: false,
      nodes: 16, edges: 14, communities: 4, refreshAvailable: true
    });
    assert.equal(out.summary.hubs[0].id, 'db_Database');
    assert.match(out.summary.report, /^# Graph Report - \. /, 'the project root is redacted from the report');
    assert.match(out.summary.report, /~\/notes/);
    noPaths(s.ws, out);
    const search = (await s.call(KNOWLEDGE_TOOL, { project: 'alpha', view: 'search', query: 'database' })).structuredContent;
    assert.deepEqual(search.nodes.map(n => n.id), ['db_Database']);
    const path = (await s.call(KNOWLEDGE_TOOL, { project: 'alpha', view: 'path', node: 'util_now', target: '.load()' })).structuredContent;
    assert.deepEqual(path.path, ['util_now', 'app_run', 'app_App', 'db_Database', 'db_load']);
    const deps = (await s.call(KNOWLEDGE_TOOL, { view: 'dependencies', query: '.run()' })).structuredContent;
    assert.deepEqual(deps.nodes.map(n => n.id).sort(), ['app_run', 'util_now', 'util_slugify']);
    const community = (await s.call(KNOWLEDGE_TOOL, { view: 'community', query: 'Storage', limit: 2 })).structuredContent;
    assert.equal(community.nodes.length, 2);
    assert.equal(community.truncated, true);
  } finally { await s.close(); }
});

test('workspace_knowledge: disabled, missing and invalid graphs; errors never echo input', async () => {
  const s = await open();
  try {
    const beta = (await s.call(KNOWLEDGE_TOOL, { project: 'beta', view: 'hubs' })).structuredContent;
    assert.equal(beta.graph.state, 'disabled', 'graphify off: the graph is not read');
    assert.deepEqual([beta.nodes, beta.summary, beta.graph.refreshAvailable], [[], null, false]);
    const gamma = (await s.call(KNOWLEDGE_TOOL, { project: 'gamma' })).structuredContent;
    assert.equal(gamma.graph.state, 'missing');
    assert.equal(gamma.graph.refreshAvailable, false);
    const unknown = await s.call(KNOWLEDGE_TOOL, { project: 'omega' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.content[0].text, 'Project not allowed.');
    const extra = await s.call(KNOWLEDGE_TOOL, { project: 'alpha', path: '/etc' });
    assert.equal(extra.isError, true);
    assert.equal(extra.content[0].text, strings.errors.invalidArguments);
    const tooDeep = await s.call(KNOWLEDGE_TOOL, { view: 'node', node: 'app_App', depth: 9 });
    assert.equal(tooDeep.isError, true);
    const missing = await s.call(KNOWLEDGE_TOOL, { view: 'node', node: 'SECRET-NODE-NAME' });
    assert.equal(missing.isError, true);
    assert.equal(missing.content[0].text, E.nodeNotFound);
    assert.equal((await s.call(KNOWLEDGE_TOOL, { view: 'search' })).content[0].text, E.queryRequired);
    assert.equal((await s.call(KNOWLEDGE_TOOL, { view: 'path', node: 'app_App' })).content[0].text, E.targetRequired);
    // A linked graph.json is reported as invalid, without reading it.
    rmSync(join(s.ws.gamma), { recursive: true });
    mkdirSync(join(s.ws.gamma, 'graphify-out'), { recursive: true });
    symlinkSync(join(s.ws.alpha, 'graphify-out', 'graph.json'), join(s.ws.gamma, 'graphify-out', 'graph.json'));
    const linked = (await s.call(KNOWLEDGE_TOOL, { project: 'gamma' })).structuredContent;
    assert.equal(linked.graph.state, 'invalid');
    assert.equal(linked.graph.refreshAvailable, false);
  } finally { await s.close(); }
});

test('workspace_knowledge_refresh: fixed invocation, allowlisted environment, graph status after', async () => {
  const s = await open();
  try {
    const r = await s.call(KNOWLEDGE_REFRESH_TOOL, { project: 'alpha' });
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    const out = r.structuredContent;
    assert.ok(KnowledgeRefreshOutput.safeParse(out).success);
    assert.equal(out.refresh.state, 'completed');
    assert.ok(out.refresh.durationMs >= 0);
    assert.equal(out.refresh.graph.state, 'available');
    noPaths(s.ws, out);
    const update = readLog(s.log).find(c => c.args[0] === 'update');
    assert.deepEqual(update.args, ['update', s.ws.alpha]);
    assert.equal(update.cwd, s.ws.alpha);
    assert.deepEqual(Object.keys(update.env).filter(k => !k.startsWith('__CF_')).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
    assert.equal(update.env.HOME, s.ws.home);
    assert.ok(!JSON.stringify(update.env).includes('sk-ant'));
    assert.equal((await s.call(KNOWLEDGE_REFRESH_TOOL, { project: 'beta' })).structuredContent.refresh.state, 'disabled');
    assert.equal((await s.call(KNOWLEDGE_REFRESH_TOOL, { project: 'gamma' })).structuredContent.refresh.state, 'not-available', 'no existing graph to refresh');
    assert.equal(readLog(s.log).filter(c => c.args[0] === 'update').length, 1, 'only the enabled project with a graph ran');
    const extra = await s.call(KNOWLEDGE_REFRESH_TOOL, { project: 'alpha', args: ['--force'] });
    assert.equal(extra.isError, true);
  } finally { await s.close(); }
});

test('workspace_knowledge_refresh: single flight, timeout and not installed', async () => {
  const slow = await open({ stub: { mode: 'ok', delayMs: 600 } });
  try {
    const [a, b] = await Promise.all([slow.call(KNOWLEDGE_REFRESH_TOOL, { project: 'alpha' }), slow.call(KNOWLEDGE_REFRESH_TOOL, { project: 'alpha' })]);
    assert.deepEqual([a.structuredContent.refresh.state, b.structuredContent.refresh.state].sort(), ['busy', 'completed']);
    assert.equal(readLog(slow.log).filter(c => c.args[0] === 'update').length, 1);
  } finally { await slow.close(); }
  const hung = await open({ stub: { mode: 'sleep' }, knowledge: { refreshTimeoutMs: 400, killGraceMs: 200 } });
  try {
    const r = (await hung.call(KNOWLEDGE_REFRESH_TOOL, {})).structuredContent;
    assert.equal(r.refresh.state, 'failed');
    assert.ok(r.refresh.durationMs >= 350 && r.refresh.durationMs < 20_000, String(r.refresh.durationMs));
    assert.equal(r.refresh.graph.state, 'available', 'the existing graph is untouched');
  } finally { await hung.close(); }
  const none = await open({ noGraphify: true });
  try {
    const r = (await none.call(KNOWLEDGE_REFRESH_TOOL, {})).structuredContent;
    assert.equal(r.refresh.state, 'not-available');
    assert.equal(r.refresh.graph.version, null);
    assert.equal(r.refresh.graph.refreshAvailable, false);
    assert.equal((await none.call(KNOWLEDGE_TOOL, {})).structuredContent.graph.state, 'available', 'graphs stay readable without Graphify');
  } finally { await none.close(); }
});

test('workspace_vault: views through the client; traversal attempts refused', async () => {
  const s = await open();
  try {
    const r = await s.call(VAULT_TOOL, {});
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    const out = r.structuredContent;
    assert.ok(VaultOutput.safeParse(out).success);
    assert.equal(out.vault.state, 'available');
    assert.equal(out.vault.notes, 2);
    assert.equal(out.vault.writable, true);
    assert.equal(out.vault.truncated, false);
    assert.deepEqual(Object.keys(out.tags).sort(), ['guide', 'inline-tag', 'intro']);
    noPaths(s.ws, out);
    const note = (await s.call(VAULT_TOOL, { view: 'note', note: 'Welcome.md' })).structuredContent.note;
    assert.equal(note.title, 'Welcome page');
    assert.deepEqual(note.links, ['Second note.md']);
    assert.deepEqual(note.backlinks, ['Second note.md']);
    assert.equal(note.frontmatter.tags, 'intro, guide');
    const search = (await s.call(VAULT_TOOL, { view: 'search', query: 'caching' })).structuredContent;
    assert.deepEqual(search.notes.map(n => n.path), ['Second note.md']);
    for (const bad of ['../Projects/alpha/graphify-out/graph.json', '/etc/passwd', 'a//b.md', '']) {
      const res = await s.call(VAULT_TOOL, { view: 'note', note: bad });
      assert.equal(res.isError, true, bad);
      assert.equal(res.content[0].text, strings.errors.invalidArguments, bad);
    }
    for (const bad of ['.obsidian/app.md', 'welcome.md', 'Missing.md']) {
      const res = await s.call(VAULT_TOOL, { view: 'note', note: bad });
      assert.equal(res.content[0].text, E.noteNotFound, bad);
    }
    const beta = (await s.call(VAULT_TOOL, { project: 'beta' })).structuredContent;
    assert.deepEqual(beta.vault, { state: 'not-configured', notes: 0, indexedAt: null, writable: false, truncated: false });
  } finally { await s.close(); }
});

test('workspace_vault_save: new note in the write folder, never overwriting; refused without a vault', async () => {
  const s = await open();
  try {
    const doc = { project: 'alpha', kind: 'decision', title: 'Adopt Graphify refresh', content: 'We refresh graphs from the panel only.', source: 'T-ABCDEFGH' };
    const first = await s.call(VAULT_SAVE_TOOL, doc);
    assert.notEqual(first.isError, true, first.content?.[0]?.text);
    assert.ok(VaultSaveOutput.safeParse(first.structuredContent).success);
    const saved = first.structuredContent.saved;
    assert.match(saved.path, /^Agent Workspace\/\d{4}-\d{2}-\d{2}-adopt-graphify-refresh\.md$/);
    noPaths(s.ws, first.structuredContent);
    const text = readFileSync(join(s.ws.vault, saved.path), 'utf8');
    assert.match(text, /^---\ntitle: "Adopt Graphify refresh"\nkind: decision\nsource_task: T-ABCDEFGH\ncreated: \S+Z\n/);
    const second = (await s.call(VAULT_SAVE_TOOL, doc)).structuredContent.saved;
    assert.equal(second.path, saved.path.replace(/\.md$/, '-2.md'));
    assert.equal(readFileSync(join(s.ws.vault, saved.path), 'utf8'), text);
    const listed = (await s.call(VAULT_TOOL, { view: 'recent' })).structuredContent;
    assert.equal(listed.vault.notes, 4, 'the index is refreshed after a save');
    const noVault = await s.call(VAULT_SAVE_TOOL, { ...doc, project: 'beta' });
    assert.equal(noVault.isError, true);
    assert.equal(noVault.content[0].text, E.vaultUnavailable);
    const badSource = await s.call(VAULT_SAVE_TOOL, { ...doc, source: '../../etc' });
    assert.equal(badSource.isError, true);
    const withPath = await s.call(VAULT_SAVE_TOOL, { ...doc, path: '/tmp/x.md' });
    assert.equal(withPath.content[0].text, strings.errors.invalidArguments);
    const large = await s.call(VAULT_SAVE_TOOL, { ...doc, content: 'é'.repeat(40_000) });
    assert.equal(large.content[0].text, E.saveTooLarge);
  } finally { await s.close(); }
  // A write folder that is a link out of the vault is refused.
  const linked = await open({ workspace: { vaultWriteFolder: 'Linked' } });
  try {
    const outside = tempDir('aw-knowledge-outside-');
    symlinkSync(outside, join(linked.ws.vault, 'Linked'));
    const r = await linked.call(VAULT_SAVE_TOOL, { kind: 'note', title: 'x', content: 'y' });
    assert.equal(r.content[0].text, E.notWritable);
    assert.equal((await linked.call(VAULT_TOOL, {})).structuredContent.vault.writable, false);
    assert.equal(existsSync(join(outside, 'x.md')), false);
    rmSync(outside, { recursive: true, force: true });
  } finally { await linked.close(); }
});

test('knowledgeStates: truthful Graphify and Obsidian provider entries', async () => {
  const context = (ws, knowledge) => ({ registry: ws.registry, appMeta: { name: 'agent-workspace', version: '0' }, deps: { knowledge } });
  const ws = setupWorkspace();
  try {
    const bin = join(ws.base, 'bin');
    mkdirSync(bin);
    const stub = makeStub(bin, { log: join(ws.base, 'log') });
    const app = join(ws.base, 'Obsidian.app');
    let states = await knowledgeStates(context(ws, { graphifyCandidates: [stub], obsidianAppPath: app, env: {} }));
    for (const p of states) assert.ok(Provider.safeParse(p).success, JSON.stringify(p));
    const [graphify, obsidian] = states;
    assert.deepEqual({ ...graphify, checkedAt: null }, { id: 'graphify', label: 'Graphify', state: 'configured', version: '0.9.69', capabilities: ['knowledge'], reason: 'enabled-for-projects', projectsEnabled: 2, checkedAt: null });
    assert.deepEqual([obsidian.state, obsidian.reason, obsidian.projectsEnabled, obsidian.version], ['configured', 'vault-configured-app-not-installed', 1, null]);
    mkdirSync(app);
    states = await knowledgeStates(context(ws, { graphifyCandidates: [join(bin, 'none')], obsidianAppPath: app, env: {} }));
    assert.deepEqual([states[0].state, states[0].reason, states[0].version], ['limited', 'not-installed-graphs-readable', null]);
    assert.equal(states[1].reason, 'vault-configured');
    rmSync(ws.vault, { recursive: true });
    states = await knowledgeStates(context(ws, { graphifyCandidates: [makeStub(bin, { mode: 'noversion', log: join(ws.base, 'log') })], obsidianAppPath: join(ws.base, 'none.app'), env: {} }));
    assert.deepEqual([states[0].state, states[0].reason], ['limited', 'version-not-verified']);
    assert.deepEqual([states[1].state, states[1].reason], ['limited', 'vault-not-found']);
  } finally { ws.cleanup(); }
  // No vault anywhere, no graph anywhere, nothing installed.
  const bare = setupWorkspace();
  try {
    rmSync(join(bare.alpha, 'graphify-out'), { recursive: true });
    const cfg = JSON.parse(readFileSync(join(bare.root, 'config', 'workspace.json'), 'utf8'));
    cfg.projects[0].knowledge.vault = null;
    writeFileSync(join(bare.root, 'config', 'workspace.json'), JSON.stringify(cfg));
    const [graphify, obsidian] = await knowledgeStates(context(bare, { graphifyCandidates: [], obsidianAppPath: join(bare.base, 'none.app'), env: {} }));
    assert.deepEqual([graphify.state, graphify.reason], ['unavailable', 'not-installed']);
    assert.deepEqual([obsidian.state, obsidian.reason, obsidian.projectsEnabled], ['limited', 'app-not-installed-plain-folders', 0]);
  } finally { bare.cleanup(); }
});
