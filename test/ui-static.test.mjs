// STATIC checks of the UI source, template and production bundle (strings,
// structure, size, absence of logging). They do not exercise behavior;
// behavioral coverage lives in test/ui-behavior.test.mjs (simulated host).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import { leaves, strings } from '../i18n/en.mjs';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const html = await readFile(new URL('../dist/monitor.html', import.meta.url), 'utf8');
const template = await readFile(new URL('../ui/monitor.html', import.meta.url), 'utf8');
// Every UI module bundled into the view (entry ui/main.mjs).
const modules = (await readdir(new URL('../ui/', import.meta.url))).filter(f => f.endsWith('.mjs')).sort();
const sources = Object.fromEntries(await Promise.all(modules.map(async f => [f, await readFile(new URL(`../ui/${f}`, import.meta.url), 'utf8')])));
const source = sources['view.mjs'];
const allSources = Object.values(sources).join('\n');
const TABS = ['overview', 'agents', 'tasks', 'activity', 'knowledge', 'memory', 'reports', 'integrations', 'settings'];

// Spanish strings from v0.1.0 that must not survive the migration.
const LEGACY_SPANISH = ['Actualizar', 'Sesiones', 'Informes', 'Conectando', 'Conectado', 'Sin consulta', 'Pantalla completa', 'Consultando', 'Última consulta', 'Detectado', 'Sin verificar', 'Esperando datos', 'Proyecto no permitido', 'lang="es"'];

test('static: bundled UI is English and self-contained', () => {
  assert.match(html, /<html lang="en">/);
  for (const needle of LEGACY_SPANISH) assert(!html.includes(needle), `legacy string present: ${needle}`);
  assert.equal((html.match(/<script>/g) || []).length, 1);
  assert.equal((html.match(/<\/script>/g) || []).length, 1);
  assert(!/<script[^>]+src=/.test(html), 'no external scripts');
  assert(!/<link[^>]+href=/.test(html), 'no external stylesheets');
  assert(html.includes(`"${pkg.version}"`), 'UI carries the package version');
  assert(Buffer.byteLength(html) < 1024 * 1024, 'bundle stays under 1 MiB');
});

test('static: inline bundle compiles and contains the MCP Apps SDK protocol methods', () => {
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  for (const method of ['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/tool-result', 'ui/notifications/host-context-changed', 'ui/request-display-mode', 'ui/notifications/size-changed']) {
    assert(script.includes(method), `missing protocol method ${method}`);
  }
});

test('static: UI source takes every visible string from the dictionary', () => {
  assert.match(source, /from '\.\.\/i18n\/en\.mjs'/);
  assert.match(source, /from '@modelcontextprotocol\/ext-apps'/);
  assert(!/window\.parent\.postMessage/.test(source), 'no hand-rolled postMessage protocol');
  assert.deepEqual(modules, ['agents-model.mjs', 'agents-view.mjs', 'dialog.mjs', 'dom.mjs', 'graph.mjs', 'integrations-view.mjs', 'kit.mjs', 'knowledge-view.mjs',
    'main.mjs', 'markdown.mjs', 'memory-view.mjs', 'overview-view.mjs', 'refresh.mjs', 'reports-view.mjs', 'settings-view.mjs', 'tasks-view.mjs', 'view.mjs'], 'new UI modules must be added to these checks');
  for (const [file, src] of Object.entries(sources)) {
    const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // No quoted literal containing a space is assigned to textContent directly.
    assert(!/textContent\s*=\s*['"`][^'"`]*\s[^'"`]*['"`]/.test(code), `${file}: hard-coded textContent literal found`);
    // No literal with letters becomes visible text, an accessible name or a placeholder.
    const lit = '([\'"`])[^\'"`]*\\p{L}[^\'"`]*\\1';
    for (const sink of [String.raw`\btext:\s*`, String.raw`textContent\s*=\s*`, String.raw`createTextNode\(\s*`, String.raw`\.append\(\s*`, String.raw`\.prepend\(\s*`,
      String.raw`setAttribute\(\s*'(?:aria-label|title|placeholder|aria-description|alt)'\s*,\s*`, String.raw`'(?:aria-label|title|placeholder|alt)':\s*`]) {
      assert.doesNotMatch(code, new RegExp(sink + lit, 'u'), `${file}: hard-coded visible text near ${sink}`);
    }
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), `${file}: markup injection API used`);
  }
  // Documented exception: the <title> fallback (replaced at runtime). Nothing else may carry text.
  const body = template.replace(/<title>[^<]*<\/title>/, '').replace(/<style>[\s\S]*?<\/style>/, '').replace(/<!--[\s\S]*?-->/g, '');
  assert.doesNotMatch(body, />[^<]*\p{L}[^<]*</u, 'template contains hard-coded visible text (punctuation placeholders are allowed)');
  assert.doesNotMatch(template, /<option/, 'project options are generated from the contract');
  for (const key of ['connection.connected', 'controls.refresh', 'sessions.heading', 'tabs.tasks', 'tasks.view.actions.approve', 'shell.capability.unavailableBody', 'sessions.emptyTitle', 'status.querying', 'footer.readOnly', 'tabs.agents', 'agents.empty.noDataBody', 'agents.provenance.session-membership', 'activity.provenance.inferred', 'autoRefresh.label']) {
    const [, value] = leaves().find(([k]) => k === key);
    assert(html.includes(JSON.stringify(value).slice(1, -1)), `dictionary value for ${key} not bundled`);
  }
});

test('static: connection, refresh, empty and error states are all represented', () => {
  for (const key of ['connecting', 'connected', 'disconnected', 'error', 'standalone', 'failed', 'hostTimeout', 'closed']) assert.equal(typeof strings.connection[key], 'string');
  assert.equal(typeof strings.controls.refreshing, 'string');
  assert.equal(typeof strings.sessions.emptyTitle, 'string');
  assert.equal(typeof strings.sessions.emptyBody, 'string');
  assert.equal(typeof strings.status.noInitialData, 'string');
  assert.match(template, /data-state="connecting"/);
  assert.match(template, /@media \(max-width:360px\)/, 'narrow sidebar layout rule present');
  assert.match(template, /aria-live="polite"/);
});

test('static: every element id used by the script exists in the template', () => {
  const used = new Set([...allSources.matchAll(/\bel\(\s*'([\w-]+)'\s*\)/g)].map(m => m[1]));
  for (const [, id] of allSources.matchAll(/'([\w-]+)':\s*(?:strings|t\(|S\.)/g)) if (!id.startsWith('aria-')) used.add(id);
  for (const [, ids] of allSources.matchAll(/for \(const id of \[([^\]]+)\]\)/g)) for (const [, id] of ids.matchAll(/'([\w-]+)'/g)) used.add(id);
  const defined = new Set([...template.matchAll(/\bid="([\w-]+)"/g)].map(m => m[1]));
  assert(used.size > 40, 'id extraction still finds the element references');
  for (const id of used) assert(defined.has(id), `script references missing element #${id}`);
  for (const tab of TABS) assert(defined.has(`view-${tab}`));
});

test('static: tabs, panels and the agent tree carry accessible roles and labels', () => {
  assert.match(template, /id="tabs" role="tablist"/);
  for (const tab of TABS) {
    assert.match(template, new RegExp(`<button role="tab" id="tab-${tab}" data-tab="${tab}" aria-controls="view-${tab}" aria-selected="(true|false)"`));
    assert.match(template, new RegExp(`<section id="view-${tab}" role="tabpanel" aria-labelledby="tab-${tab}"`));
    assert.equal(typeof strings.tabs[tab], 'string');
  }
  assert.equal((template.match(/aria-selected="true"/g) || []).length, 1, 'one selected tab');
  assert.match(sources['agents-view.mjs'], /role: 'tree'/);
  assert.match(sources['agents-view.mjs'], /role: 'treeitem'/);
  assert.match(sources['agents-view.mjs'], /role: 'group'/);
  for (const k of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter']) assert(sources['agents-view.mjs'].includes(`'${k}'`), `tree key ${k}`);
  for (const id of ['agent-search', 'filter-state', 'filter-provenance', 'filter-background', 'activity-kind', 'activity-scope']) {
    assert.match(template, new RegExp(`<label class="field[^"]*"><span id="${id}-label"></span><(input|select)[^>]* id="${id}"`), `${id} has a visible label`);
  }
  assert.match(template, /id="auto-refresh" checked/, 'automatic refresh is on by default and visible');
  assert.match(template, /aria-labelledby="detail-title"/);
});

test('static: the bundle carries no fixture or sample agent data', () => {
  for (const needle of ['A-AAAAAA', 'S-AAAAAA', 'A-QQQQQQ', 'probe-reader', 'probe-writer', 'airlock-agent', 'async_launched']) {
    assert(!html.includes(needle), `fixture value bundled: ${needle}`);
  }
  for (const f of modules) assert.doesNotMatch(sources[f], /from '\.\.\/test\//, `${f} imports test code`);
});

test('static F04: the production bundle contains no console calls or debugger statements', () => {
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotMatch(script, /console\.(log|debug|info|warn|error|trace)\s*\(/);
  assert.doesNotMatch(script, /\bdebugger\b/);
});

test('static F15: server and deploy sources pass no literal titles, descriptions or messages', async () => {
  for (const file of ['../server.mjs', '../deploy/cli.mjs', '../build.mjs']) {
    const src = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\b(title|description|instructions):\s*['"`]/, file);
    assert.doesNotMatch(src, /console\.(log|error)\(\s*['"`]/, file);
  }
});

test('static: the v1.0 shell has the responsive navigation, an accessible confirmation dialog and labelled forms', () => {
  assert.match(template, /<div class="shell" id="shell" data-layout="tabs">/);
  assert.match(template, /id="tabs" role="tablist" aria-orientation="horizontal"/);
  assert.match(template, /\.shell\[data-layout=sidebar\] \.frame\{display:grid/, 'sidebar layout rule');
  assert.match(template, /<div id="dialog" class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" aria-describedby="dialog-body">/);
  assert.ok(template.indexOf('id="dialog-layer"') > template.indexOf('</footer>'), 'the dialog sits outside the inert shell');
  // Every form control of the new panels has a visible label (wrapping label with a text span, or a legend).
  const controls = [...template.matchAll(/<(input|select|textarea)\b[^>]*\bid="([\w-]+)"/g)].map(m => m[2]);
  assert.ok(controls.length > 50);
  for (const id of controls) {
    if (id === 'auto-refresh') continue;
    assert.match(template, new RegExp(`<label class="(field|check)[^"]*">(<span id="[\\w-]+-label"></span>)?<(input|select|textarea)[^>]*id="${id}"`), `${id} is labelled`);
  }
});

test('static: the bundle carries no v1.0 fixture data', () => {
  for (const needle of ['Audit the parser fixture', 'Atlas Fixture Lab', 'Parser audit fixture summary', 'Fixture report', 'window.__pwned', 'evil.example',
    'cli_authenticated', 'login_required', 'node admin/cli.mjs policy', 'T-AAAAAAAA', 'M-AAAAAAAA', 'P-AAAAAAAA', 'n-parser']) {
    assert(!html.includes(needle), `fixture value bundled: ${needle}`);
  }
});
