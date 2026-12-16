// Behavioral tests of the v1.0 shell: responsive navigation, the dynamic
// project selector, capability states, theme and preferences. The real view
// runs in the simulated MCP Apps host against the real MCP server with
// contract-valid fake tool modules (test/ui-fixtures/backend.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { PROJECTS } from '../shared/contract.mjs';
import { ProjectConfig } from '../shared/workspace-contract.mjs';
import { deferred, fakeTimers, snapshotFor, startHost, VERSION } from './ui-host.mjs';
import { createBackend, PROJECT_FIXTURES, registryFor } from './ui-fixtures/backend.mjs';
import { active, assertCleanText, emptyReason, openPanel, tick, waitFor } from './ui-fixtures/helpers.mjs';

const VIEWS = ['overview', 'agents', 'tasks', 'activity', 'knowledge', 'memory', 'reports', 'integrations', 'settings'];

test('shell: vertical sidebar on wide panels, compact tab bar on narrow ones, with the matching orientation', async () => {
  const h = await startHost({ width: 1200 });
  try {
    const shell = h.$('shell');
    assert.equal(shell.dataset.layout, 'sidebar');
    assert.equal(h.$('tabs').getAttribute('aria-orientation'), 'vertical');
    const tabs = [...h.$('tabs').querySelectorAll('[role=tab]')];
    assert.deepEqual(tabs.map(b => b.dataset.tab), VIEWS);
    tabs[0].focus();
    h.key(tabs[0], 'ArrowDown');
    assert.equal(active(h), tabs[1], 'Down moves in the vertical sidebar');
    assert.equal(h.view.state.tab, 'agents');
    h.setWidth(340);
    assert.equal(shell.dataset.layout, 'tabs', 'narrow panels (≤ 360 px) use the tab bar');
    assert.equal(h.$('tabs').getAttribute('aria-orientation'), 'horizontal');
    h.key(active(h), 'ArrowRight');
    assert.equal(h.view.state.tab, 'tasks');
    h.setWidth(899);
    assert.equal(shell.dataset.layout, 'tabs');
    h.setWidth(900);
    assert.equal(shell.dataset.layout, 'sidebar');
    // Every section is a labelled tabpanel; exactly one is visible.
    for (const view of VIEWS) {
      const panel = h.$(`view-${view}`);
      assert.equal(panel.getAttribute('role'), 'tabpanel');
      assert.equal(panel.hidden, view !== 'tasks');
    }
    // The sessions list lives in the Agents section now.
    assert.ok(h.$('view-agents').contains(h.$('sessions')));
    assert.equal(h.text('sessions-heading'), strings.sessions.heading);
  } finally { await h.close(); }
});

test('shell: without v1.0 tools every new panel explains that the capability is unavailable and nothing is called', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.ready();
    assert.equal(h.view.state.caps.status, 'ok');
    await h.view.selectProject('woodland');
    const reasons = ['tasks-list', 'kn-graph-blocker', 'kn-vault-blocker', 'mem-blocker', 'rep-blocker', 'ho-blocker', 'int-cards', 'set-blocker', 'ov-tasks', 'ov-providers']
      .map(id => [id, emptyReason(h, id)]);
    for (const [id, reason] of reasons) assert.equal(reason, 'unavailable', `${id} shows the unavailable state`);
    assert.match(h.text('mem-blocker'), new RegExp(t('shell.capability.unavailableTitle', { feature: strings.shell.features.memory })));
    assert.match(h.text('mem-blocker'), new RegExp(strings.shell.capability.unavailableBody));
    assert.equal(h.$('tasks-new').hidden, true, 'no create button for a missing capability');
    assert.equal(h.$('ov-summary').querySelector('[data-metric=approvals]').dataset.known, 'false', 'unknown counts are not shown as zero');
    assert.equal(h.$('ov-summary').querySelector('[data-metric=approvals] .metric').textContent, strings.metrics.empty);
    assert.equal(h.$('ov-actions').hidden, true, 'no quick action for features that do not exist');
    assert.equal(h.text('footer-readonly'), strings.footer.readOnly, 'the footer stays truthful: no tasks run');
    assert.deepEqual([...new Set(h.toolCalls.map(c => c.name))].sort(), ['workspace_agents', 'workspace_info', 'workspace_monitor']);
    assertCleanText(h);
  } finally { await h.close(); }
});

test('shell: capability states while checking, after a failed read (Refresh retries) and when disconnected', async () => {
  let fail = true;
  const backend = createBackend();
  const h = await startHost({
    modules: backend.modules, registry: registryFor(),
    interceptTool: async (params, forward) => (params.name === 'workspace_info' && fail ? { isError: true, content: [{ type: 'text', text: 'boom' }] } : forward())
  });
  try {
    await h.ready();
    assert.equal(h.view.state.caps.status, 'error');
    assert.equal(emptyReason(h, 'mem-blocker'), 'caps-error');
    assert.equal(emptyReason(h, 'tasks-list'), 'caps-error');
    fail = false;
    h.click(h.$('refresh'));
    await waitFor(() => h.view.state.caps.status === 'ok', { message: 'capabilities after retry' });
    await waitFor(() => h.$('tasks-list').querySelector('[role=listbox]'), { message: 'tasks after retry' });
    assert.equal(h.text('footer-readonly'), strings.footer.tasks);
    await h.bridge.close();
    await waitFor(() => h.$('connection').dataset.state === 'disconnected');
    for (const id of ['tasks-list', 'mem-blocker', 'int-cards', 'set-blocker', 'kn-graph-blocker', 'ov-tasks']) assert.equal(emptyReason(h, id), 'disconnected', `${id} disconnected`);
    assert.equal(h.$('tasks-list').querySelector('[role=option]'), null, 'no stale task is shown');
    assertCleanText(h);
  } finally { await h.close(); }
});

test('shell: the project selector comes from workspace_projects, hides inactive projects and honours the default project', async () => {
  const { h, backend } = await openPanel({ project: null, backend: { defaultProject: 'airlock' } });
  try {
    await waitFor(() => h.$('project').options.length === 3, { message: 'registry projects' });
    assert.deepEqual([...h.$('project').options].map(o => [o.value, o.textContent]), [['woodland', 'Woodland'], ['airlock', 'Airlock Lab'], ['atlas-lab', 'Atlas Fixture Lab']]);
    assert.ok(![...h.$('project').options].some(o => o.value === 'smithy'), 'inactive projects are hidden');
    assert.equal(h.$('project').value, 'airlock', 'the registry default is selected before any choice');
    h.change(h.$('project'), 'atlas-lab');
    await waitFor(() => h.view.state.data?.project === 'atlas-lab', { message: 'atlas-lab data' });
    assert.equal(h.calls.at(-1).project, 'atlas-lab');
    assert.equal(backend.named('workspace_tasks').at(-1).args.project, 'atlas-lab', 'domain reads follow the selected project');
    // A host request for a well-formed project outside the list is shown truthfully.
    await h.bridge.sendToolInput({ arguments: { project: 'zeta-lab' } });
    assert.equal(h.view.state.host.phase, 'closed', 'the user owns the view after choosing a project');
  } finally { await h.close(); }
  // Before the registry loads, the built-in list (empty) is the fallback.
  const h2 = await startHost();
  try {
    assert.deepEqual([...h2.$('project').options].map(o => o.value), PROJECTS.map(p => p.id));
    await h2.bridge.sendToolInput({ arguments: { project: 'zeta-lab' } });
    await waitFor(() => h2.$('project').value === 'zeta-lab', { message: 'host project shown' });
    assert.ok([...h2.$('project').options].some(o => o.value === 'zeta-lab'));
  } finally { await h2.close(); }
});

test('shell: the theme follows the host unless preferences.theme overrides it', async () => {
  const { h } = await openPanel({ backend: { preferences: { theme: 'dark', autoRefresh: true, refreshSeconds: 10, defaultProject: 'woodland' } }, hostContext: { theme: 'light' } });
  try {
    const root = h.window.document.documentElement;
    await waitFor(() => root.getAttribute('data-theme') === 'dark', { message: 'preference applied' });
    assert.equal(root.dataset.themePreference, 'dark');
    assert.equal(root.style.colorScheme, 'dark');
    await h.bridge.sendHostContextChange({ theme: 'light' });
    await tick(20);
    assert.equal(root.getAttribute('data-theme'), 'dark', 'the override wins over the host');
    // Saving "system" in Settings returns control to the host theme.
    h.view.selectTab('settings');
    await waitFor(() => !h.$('set-main').hidden, { message: 'settings' });
    h.fillIn(h.$('pref-theme'), 'system');
    h.submit(h.$('set-prefs'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await waitFor(() => root.getAttribute('data-theme') === 'light', { message: 'host theme again' });
    assert.equal(root.dataset.themePreference, 'system');
  } finally { await h.close(); }
});

test('shell: preferences set the automatic refresh switch and interval', async () => {
  const timers = fakeTimers();
  const { h } = await openPanel({ project: null, timers, backend: { preferences: { theme: 'system', autoRefresh: false, refreshSeconds: 30, defaultProject: 'woodland' } } });
  try {
    await waitFor(() => h.$('auto-refresh').checked === false, { message: 'auto refresh off' });
    assert.deepEqual(timers.delays().filter(ms => ms !== 2500), [], 'no automatic refresh timer');
    assert.equal(h.text('auto-status'), strings.autoRefresh.off);
    h.$('auto-refresh').checked = true;
    h.$('auto-refresh').dispatchEvent(new h.window.Event('change'));
    assert.deepEqual(timers.delays().filter(ms => ms !== 2500), [30000], 'the preferred interval');
    assert.equal(h.text('auto-status'), t('autoRefresh.every', { seconds: 30 }));
  } finally { await h.close(); }
});

test('shell: navigation badges count approvals and memory proposals', async () => {
  const { h } = await openPanel();
  try {
    await waitFor(() => !h.$('tab-tasks').querySelector('.nav-badge').hidden, { message: 'tasks badge' });
    const badge = tab => h.$(`tab-${tab}`).querySelector('.nav-badge');
    assert.equal(badge('tasks').querySelector('[aria-hidden=true]').textContent, '1');
    assert.equal(badge('tasks').querySelector('.sr-only').textContent, t('shell.nav.approvalsBadge', { count: 1 }));
    assert.equal(badge('memory').querySelector('[aria-hidden=true]').textContent, '2');
    assert.equal(badge('overview').hidden, true);
    assert.equal(h.$('tab-tasks').querySelector('.tab-label').textContent, strings.tabs.tasks);
  } finally { await h.close(); }
});

test('shell: the footer and version metadata stay truthful with task capabilities', async () => {
  const { h } = await openPanel();
  try {
    assert.equal(h.text('footer-readonly'), strings.footer.tasks);
    assert.equal(h.text('app-subtitle'), strings.app.subtitle);
    assert.equal(h.text('server-version'), t('app.serverVersion', { version: VERSION }));
  } finally { await h.close(); }
});

test('shell: on a first run the Overview explains how to register a project, and Refresh says so instead of failing', async () => {
  const backend = createBackend({ projects: [], defaultProject: null });
  const registered = [];
  const h = await startHost({ modules: backend.modules, registry: registryFor(registered, null) });
  try {
    await h.ready();
    const card = h.$('ov-onboarding');
    await waitFor(() => !card.hidden, { message: 'onboarding card' });
    assert.equal(card.querySelector('h2').textContent, strings.shell.overview.onboarding.title);
    assert.equal(card.querySelector('code').textContent, strings.shell.overview.onboarding.command);
    assert.equal(h.$('project').options.length, 0, 'no project to choose');
    await h.view.refresh();
    assert.equal(h.text('message'), t('errors.noProjects'));
    assert.equal(h.calls.length, 0, 'nothing is read without a project');
    await waitFor(() => card.querySelector('[data-action="add-project"]'), { message: 'add button once settings are known' });
    h.click(card.querySelector('[data-action="add-project"]'));
    assert.equal(h.view.state.tab, 'settings');
    assert.equal(active(h), h.$('set-project-add'), 'the Add project button has the focus');
    assertCleanText(h);
    // A project registered outside the open panel (admin CLI): Refresh reads the registry again.
    const project = PROJECT_FIXTURES[0];
    registered.push({ ...project, roots: [...project.roots] });
    backend.state.projects.push({ ...ProjectConfig.parse(project), rootsPresent: [true] });
    backend.state.preferences.defaultProject = project.id;
    await h.view.refresh();
    assert.equal(h.view.state.data?.project, project.id, 'the registry default is shown');
    assert.equal(h.$('project').value, project.id);
    assert.equal(h.calls.length, 1);
    await waitFor(() => card.hidden, { message: 'onboarding card hidden' });
  } finally { await h.close(); }
});

test('shell: a project-less Refresh waiting for the registry never overrides a later project choice', async () => {
  const gate = deferred();
  const h = await startHost({ collect: async p => snapshotFor(p), interceptTool: async (params, forward) => { if (params.name === 'workspace_info') await gate.promise; return forward(); } });
  try {
    assert.equal(h.$('project').value, '', 'no project is known yet');
    const waiting = h.view.refresh();
    await h.bridge.sendToolInput({ arguments: { project: 'woodland' } });
    await tick(10);
    assert.equal(h.view.state.host.phase, 'closed', 'the owner clicked Refresh first: host input no longer applies');
    await h.view.selectProject('airlock');
    assert.equal(h.view.state.data.project, 'airlock');
    gate.resolve();
    await waiting;
    await h.ready();
    await tick(20);
    assert.deepEqual(h.calls.map(c => c.project), ['airlock'], 'the waiting Refresh started nothing');
    assert.equal(h.view.state.data.project, 'airlock');
    assert.equal(h.$('project').value, 'airlock');
    assert.equal(h.view.state.inflight, null);
  } finally { gate.resolve(); await h.close(); }
});

test('shell: the Overview shows no first-run card while the registry is unread or has projects', async () => {
  const gate = deferred();
  const h = await startHost({ collect: async p => snapshotFor(p), interceptTool: async (params, forward) => { if (params.name === 'workspace_info') await gate.promise; return forward(); } });
  try {
    assert.equal(h.$('ov-onboarding').hidden, true, 'not shown before the projects are known');
    gate.resolve();
    await h.ready();
    await tick(10);
    assert.equal(h.$('ov-onboarding').hidden, true, 'not shown when projects are registered');
    assert.equal(h.$('project').value, 'woodland', 'the first registered project is selected');
  } finally { gate.resolve(); await h.close(); }
});
