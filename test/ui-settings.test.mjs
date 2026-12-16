// Behavioral tests of the Integrations and Settings panels (v1.0): truthful
// provider states, project and profile edits with confirmation and revision
// conflicts, read-only policies, preferences, export and import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { action, active, assertCleanText, callsOf, emptyReason, openPanel, tick, waitFor } from './ui-fixtures/helpers.mjs';

const V = strings.settings.view;
const I = strings.integrations.view;
const updates = backend => backend.named('workspace_settings_update').map(c => c.args);

async function openSettings(options = {}) {
  const r = await openPanel({ tab: 'settings', ...options });
  await waitFor(() => r.h.$('set-projects').querySelectorAll('[data-project]').length > 0, { message: 'settings' });
  return r;
}

const projectCard = (h, id) => h.$('set-projects').querySelector(`li[data-project="${id}"]`);

test('integrations: one card per provider with its truthful state, version, capabilities and reason; refresh re-checks', async () => {
  const { h, backend } = await openPanel({ tab: 'integrations' });
  try {
    await waitFor(() => h.$('int-cards').querySelectorAll('[data-provider]').length === 6, { message: 'cards' });
    const card = id => h.$('int-cards').querySelector(`[data-provider="${id}"]`);
    assert.deepEqual(['claude-code', 'codex', 'trae', 'chatgpt', 'graphify', 'obsidian'].map(id => card(id).dataset.state),
      ['connected', 'requires-authorization', 'limited', 'limited', 'available', 'unavailable']);
    for (const state of ['connected', 'requires-authorization', 'limited', 'available', 'unavailable']) {
      const c = h.$('int-cards').querySelector(`[data-state="${state}"]`);
      assert.equal(c.querySelector('[data-pstate]').textContent, I.state[state]);
      assert.match(c.textContent, new RegExp(I.stateHelp[state]));
    }
    assert.match(card('claude-code').textContent, /2\.1\.3/);
    assert.match(card('obsidian').textContent, new RegExp(I.unknownVersion));
    assert.deepEqual([...card('trae').querySelectorAll('[data-capability]')].map(c => c.textContent), [I.capability.observe, I.capability.handoff]);
    assert.equal(card('codex').querySelector('code').textContent, 'login_required', 'reasons are machine tokens shown verbatim');
    assert.equal(card('claude-code').querySelector('.card .fields, .fields') !== null, true);
    h.click(h.$('int-refresh'));
    await waitFor(() => backend.named('workspace_integrations').some(c => c.args.refresh === true), { message: 're-check' });
    assertCleanText(h);
  } finally { await h.close(); }
});

test('settings: projects with roots presence; edits send only changed fields after confirmation', async () => {
  const { h, backend } = await openSettings();
  try {
    assert.equal(h.$('set-registry').querySelector('[data-registry]').dataset.registry, 'file');
    assert.match(h.text('set-registry'), /rev-1/);
    const atlas = projectCard(h, 'atlas-lab');
    assert.equal(atlas.querySelector('[data-present]').dataset.present, 'false');
    assert.equal(atlas.querySelector('[data-present]').textContent, V.projects.rootMissing);
    assert.equal(projectCard(h, 'smithy').dataset.active, 'false', 'inactive projects are listed in Settings');
    h.click(projectCard(h, 'woodland').querySelector('[data-action=edit-project]'));
    assert.equal(h.$('set-project-form').hidden, false);
    assert.equal(h.$('spf-id').disabled, true);
    assert.equal(h.$('spf-label').value, 'Woodland');
    h.submit(h.$('set-project-form'));
    assert.equal(h.text('spf-error'), V.errors.noChanges, 'an unchanged form sends nothing');
    h.fillIn(h.$('spf-roots'), '/etc/passwd');
    h.submit(h.$('set-project-form'));
    assert.equal(h.text('spf-error'), V.errors.roots);
    h.fillIn(h.$('spf-roots'), 'Projects/woodland\nProjects/woodlandworktree');
    h.fillIn(h.$('spf-label'), 'Woodland Atlas');
    h.fillIn(h.$('spf-timeout'), '45');
    h.submit(h.$('set-project-form'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), t('settings.view.projects.confirmEditTitle', { label: 'Woodland' }));
    assert.match(h.dialog.body(), /Woodland Atlas/);
    h.dialog.cancel();
    await tick(20);
    assert.equal(updates(backend).length, 0, 'nothing is sent without confirmation');
    h.submit(h.$('set-project-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update');
    assert.deepEqual(updates(backend)[0], {
      revision: 'rev-1',
      change: { kind: 'project-update', project: { id: 'woodland', label: 'Woodland Atlas', roots: ['Projects/woodland', 'Projects/woodlandworktree'], limits: { maxConcurrent: 2, timeoutMinutes: 45, maxBudgetUsd: 2, maxTurns: 40 } } }
    });
    await waitFor(() => h.$('set-project-form').hidden && /rev-2/.test(h.text('set-registry')), { message: 'saved with a new revision' });
    assert.equal(projectCard(h, 'woodland').querySelector('strong').textContent, 'Woodland Atlas');
    // The selector follows the registry change.
    await waitFor(() => [...h.$('project').options].some(o => o.textContent === 'Woodland Atlas'), { message: 'selector updated' });
  } finally { await h.close(); }
});

test('settings: a revision conflict is detected after a fresh read and the form keeps its values', async () => {
  const { h, backend } = await openSettings();
  try {
    h.click(projectCard(h, 'airlock').querySelector('[data-action=edit-project]'));
    h.fillIn(h.$('spf-description'), 'Robots at the gate.');
    backend.state.revision = 'rev-7'; // another editor saved meanwhile
    h.submit(h.$('set-project-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await waitFor(() => h.text('spf-error') === V.errors.conflict, { message: 'conflict message' });
    assert.equal(h.text('message'), V.errors.conflict);
    assert.equal(h.$('set-project-form').hidden, false, 'the form stays open');
    assert.equal(h.$('spf-description').value, 'Robots at the gate.', 'with the owner’s values');
    assert.match(h.text('set-registry'), /rev-7/, 'the latest settings are shown');
    // Applying again uses the new revision.
    h.submit(h.$('set-project-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await waitFor(() => h.$('set-project-form').hidden, { message: 'saved on retry' });
    assert.equal(updates(backend).at(-1).revision, 'rev-7');
  } finally { await h.close(); }
});

test('settings: add a project (validated), deactivate one, each confirmed', async () => {
  const { h, backend } = await openSettings();
  try {
    h.click(h.$('set-project-add'));
    assert.equal(active(h), h.$('spf-heading'));
    h.fillIn(h.$('spf-id'), 'Bad Id');
    h.fillIn(h.$('spf-label'), 'Nova');
    h.fillIn(h.$('spf-roots'), 'Projects/Nova');
    h.submit(h.$('set-project-form'));
    assert.equal(h.text('spf-error'), V.errors.projectId);
    h.fillIn(h.$('spf-id'), 'nova');
    h.fillIn(h.$('spf-vault'), '../outside');
    h.submit(h.$('set-project-form'));
    assert.equal(h.text('spf-error'), V.errors.vault);
    h.fillIn(h.$('spf-vault'), '');
    h.submit(h.$('set-project-form'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.projects.confirmAddTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update');
    const change = updates(backend)[0].change;
    assert.equal(change.kind, 'project-add');
    assert.deepEqual({ id: change.project.id, label: change.project.label, roots: change.project.roots, vault: change.project.vault }, { id: 'nova', label: 'Nova', roots: ['Projects/Nova'], vault: null });
    await waitFor(() => projectCard(h, 'nova'), { message: 'new project listed' });
    h.click(projectCard(h, 'airlock').querySelector('[data-action=toggle-project]'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), t('settings.view.projects.deactivateTitle', { label: 'Airlock Lab' }));
    assert.equal(h.$('dialog-confirm').dataset.tone, 'danger');
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update', 2);
    assert.deepEqual(updates(backend)[1].change, { kind: 'project-update', project: { id: 'airlock', active: false } });
    await waitFor(() => projectCard(h, 'airlock').dataset.active === 'false');
    await waitFor(() => ![...h.$('project').options].some(o => o.value === 'airlock'), { message: 'deactivated project hidden from the selector' });
  } finally { await h.close(); }
});

test('settings: CLI-only policies are read-only with the admin command; profiles are added read-only', async () => {
  const { h, backend } = await openSettings();
  try {
    const policies = h.$('set-policies');
    assert.equal(policies.querySelectorAll('input, select, button').length, 0, 'no control can change a CLI-only policy');
    const airlock = policies.querySelector('[data-project=airlock]');
    assert.match(airlock.textContent, new RegExp(t('settings.view.policies.state', { label: V.policies.writeTasks, state: V.policies.enabled })));
    assert.equal(policies.querySelector('[data-hint=admin] code').textContent, 'node admin/cli.mjs policy');
    // Built-in write profile: no edit or remove here.
    const implementer = h.$('set-profiles').querySelector('[data-profile=implementer]');
    assert.equal(implementer.dataset.access, 'write');
    assert.equal(implementer.querySelector('[data-action]'), null);
    assert.match(implementer.textContent, new RegExp(V.profiles.writeManaged));
    h.click(h.$('set-profile-add'));
    h.fillIn(h.$('sxf-id'), 'analyst');
    h.fillIn(h.$('sxf-label'), 'Docs reader');
    h.submit(h.$('set-profile-form'));
    assert.equal(h.text('sxf-error'), V.errors.profileExists);
    h.fillIn(h.$('sxf-id'), 'docs-reader');
    h.fillIn(h.$('sxf-provider'), 'codex');
    h.fillIn(h.$('sxf-role'), 'reviewer');
    h.fillIn(h.$('sxf-model'), 'bad model!');
    h.submit(h.$('set-profile-form'));
    assert.equal(h.text('sxf-error'), V.errors.model);
    h.fillIn(h.$('sxf-model'), '');
    h.fillIn(h.$('sxf-projects').querySelector('input[value=woodland]'), true);
    h.submit(h.$('set-profile-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update');
    assert.deepEqual(updates(backend)[0].change, {
      kind: 'profile-upsert',
      profile: { id: 'docs-reader', label: 'Docs reader', provider: 'codex', role: 'reviewer', access: 'read-only', model: null, instructions: '', projects: ['woodland'] }
    });
    await waitFor(() => h.$('set-profiles').querySelector('[data-profile=docs-reader]'), { message: 'profile listed' });
    h.click(h.$('set-profiles').querySelector('[data-profile=docs-reader] [data-action=remove-profile]'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update', 2);
    assert.deepEqual(updates(backend)[1].change, { kind: 'profile-remove', id: 'docs-reader' });
    assertCleanText(h);
  } finally { await h.close(); }
});

test('settings: preferences are saved after confirmation and applied (interval, theme)', async () => {
  const { h, backend } = await openSettings();
  try {
    h.fillIn(h.$('pref-interval'), '5');
    h.submit(h.$('set-prefs'));
    assert.equal(h.text('pref-error'), V.errors.interval);
    h.fillIn(h.$('pref-interval'), '60');
    h.fillIn(h.$('pref-theme'), 'dark');
    h.fillIn(h.$('pref-project'), 'airlock');
    h.submit(h.$('set-prefs'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_settings_update');
    assert.deepEqual(updates(backend)[0].change, { kind: 'preferences', preferences: { theme: 'dark', autoRefresh: true, refreshSeconds: 60, defaultProject: 'airlock' } });
    await waitFor(() => h.window.document.documentElement.getAttribute('data-theme') === 'dark', { message: 'theme applied' });
    await waitFor(() => h.text('auto-status') === t('autoRefresh.every', { seconds: 60 }), { message: 'interval applied' });
  } finally { await h.close(); }
});

test('settings: export is confirmed and downloaded; import validates, reports problems and applies only after confirmation', async () => {
  const { h, backend } = await openSettings({ hostCapabilities: { downloadFile: {} } });
  try {
    h.fillIn(h.$('exp-scopes').querySelector('input[value=memory]'), true);
    h.click(h.$('exp-run'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.export.confirmTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_export');
    assert.deepEqual(backend.named('workspace_export')[0].args, { scopes: ['profiles', 'preferences', 'project-templates', 'memory'], project: 'woodland' });
    await waitFor(() => action(h, 'exp-output', 'download-export'), { message: 'export ready' });
    h.click(action(h, 'exp-output', 'download-export'));
    await waitFor(() => h.downloads.length === 1);
    const exported = h.downloads[0].contents[0].resource;
    assert.equal(exported.uri, 'file:///agent-workspace-export.json');
    assert.equal(exported.mimeType, 'application/json');
    const bundle = JSON.parse(exported.text);
    assert.equal(bundle.format, 'agent-workspace-bundle');
    // Import: client-side JSON check, then server validation.
    h.click(h.$('imp-validate'));
    assert.equal(h.$('imp-report').querySelector('[data-problem=client]').textContent, V.import.empty);
    h.fillIn(h.$('imp-text'), '{not json');
    h.click(h.$('imp-validate'));
    assert.equal(h.$('imp-report').textContent, V.import.invalidJson);
    assert.equal(backend.named('workspace_import').length, 0);
    h.fillIn(h.$('imp-text'), JSON.stringify({ format: 'something-else' }));
    h.click(h.$('imp-validate'));
    await waitFor(() => h.$('imp-report').querySelector('[data-valid=false]'), { message: 'invalid bundle report' });
    assert.match(h.text('imp-report'), /The bundle format is not agent-workspace-bundle\./);
    assert.equal(h.$('imp-apply').disabled, true, 'an invalid bundle cannot be applied');
    h.fillIn(h.$('imp-text'), JSON.stringify(bundle));
    assert.equal(h.$('imp-apply').disabled, true, 'editing the text requires a new validation');
    h.click(h.$('imp-validate'));
    await waitFor(() => h.$('imp-report').querySelector('[data-valid=true]'), { message: 'valid bundle report' });
    assert.deepEqual(backend.named('workspace_import').at(-1).args.mode, 'validate');
    assert.equal(h.$('imp-apply').disabled, false);
    h.click(h.$('imp-apply'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.import.confirmTitle);
    h.dialog.cancel();
    await tick(20);
    assert.equal(backend.named('workspace_import').filter(c => c.args.mode === 'apply').length, 0);
    h.click(h.$('imp-apply'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await waitFor(() => backend.named('workspace_import').some(c => c.args.mode === 'apply'), { message: 'apply' });
    const apply = backend.named('workspace_import').find(c => c.args.mode === 'apply').args;
    assert.equal(apply.revision, 'rev-1');
    assert.equal(apply.project, 'woodland');
    await waitFor(() => h.$('imp-report').querySelector('[data-applied=true]'), { message: 'applied' });
    assert.equal(h.text('message'), V.import.applied);
  } finally { await h.close(); }
});

test('settings: an invalid registry is explained and nothing can be edited; a missing tool shows the unavailable state', async () => {
  const { h } = await openSettings({ backend: { registry: 'invalid' } });
  try {
    assert.equal(h.$('set-registry').querySelector('[data-registry]').dataset.registry, 'invalid');
    assert.match(h.text('set-registry'), new RegExp(V.registry.notes.invalid));
    assert.equal(h.$('set-project-add').hidden, true);
    assert.equal(h.$('set-projects').querySelector('[data-action]'), null);
    assert.equal(h.$('pref-submit').disabled, true);
  } finally { await h.close(); }
  const { h: h2 } = await openPanel({ tab: 'settings', backend: { tools: ['workspace_projects'] } });
  try {
    assert.equal(emptyReason(h2, 'set-blocker'), 'unavailable');
    assert.equal(h2.$('set-main').hidden, true);
  } finally { await h2.close(); }
});
