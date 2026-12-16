// Settings panel (v1.0): projects, read-only policies, agent profiles,
// preferences, export and import.
//
// Data comes from the app-only workspace_settings tool; every change goes
// through the app-only workspace_settings_update with the revision it was
// computed from, and only after the owner confirms it. A rejected update is
// followed by a fresh read: when the revision moved, the change was computed
// from stale settings and the owner is told so (the form keeps its values).
// Policies that widen what agents may do (write tasks, providers, data
// sharing) are displayed read-only with the admin CLI command; profiles
// created here are always read-only.
import { strings, t } from '../i18n/en.mjs';
import {
  EXPORT_SCOPES, EXPORT_TOOL, ExportOutput, IMPORT_TOOL, ImportOutput, SETTINGS_TOOL, SETTINGS_UPDATE_TOOL, SettingsUpdateInput, parseSettingsOutput
} from '../shared/settings-contract.mjs';
import { AGENT_ROLES, EXECUTION_PROVIDERS, THEMES } from '../shared/workspace-contract.mjs';
import { PROJECT_ID, validRoot } from '../shared/projects.mjs';
import { chip, fields, fill, fillSelect, h, memo, setText, signature } from './dom.mjs';
import { blocker, formatBytes, labelOf, parserOf, resourceBlocker, stateCard } from './kit.mjs';

const V = strings.settings.view;
const TV = strings.tasks.view;
const parseExport = parserOf(ExportOutput);
const parseImport = parserOf(ImportOutput);
const IMPORT_MAX_CHARS = 2 * 1024 * 1024;
const PROFILE_ID = /^[a-z][a-z0-9-]{1,31}$/;

export function createSettingsPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const ui = { acting: false, projectForm: null, profileForm: null, exported: null, importBundle: null, importReport: null };
  const memos = { registry: memo(), projects: memo(), policies: memo(), profiles: memo(), prefs: memo() };

  const state = () => ctx.resources.settings.state;
  const settings = () => (state().status === 'ok' ? state().data : null);
  const editable = () => ctx.has(SETTINGS_UPDATE_TOOL) && settings()?.registry !== 'invalid' && typeof settings()?.revision === 'string';

  function fillStaticText() {
    const S = V;
    const map = {
      'set-projects-heading': S.projects.heading, 'set-project-add': S.projects.add, 'spf-id-label': S.projects.fields.id, 'spf-label-label': S.projects.fields.label,
      'spf-description-label': S.projects.fields.description, 'spf-roots-label': S.projects.fields.roots, 'spf-vault-label': S.projects.fields.vault,
      'spf-graphify-label': S.projects.fields.graphify, 'spf-concurrent-label': S.projects.fields.maxConcurrent, 'spf-timeout-label': S.projects.fields.timeoutMinutes,
      'spf-budget-label': S.projects.fields.maxBudgetUsd, 'spf-turns-label': S.projects.fields.maxTurns, 'spf-retention-label': S.projects.fields.retentionDays,
      'spf-hint': S.projects.rootsHint, 'spf-cancel': strings.shell.dialog.cancel,
      'set-policies-heading': S.policies.heading, 'set-policies-intro': S.policies.intro,
      'set-profiles-heading': S.profiles.heading, 'set-profile-add': S.profiles.add, 'sxf-id-label': S.profiles.fields.id, 'sxf-label-label': S.profiles.fields.label,
      'sxf-provider-label': S.profiles.fields.provider, 'sxf-role-label': S.profiles.fields.role, 'sxf-model-label': S.profiles.fields.model,
      'sxf-projects-label': S.profiles.fields.projects, 'sxf-instructions-label': S.profiles.fields.instructions, 'sxf-hint': S.profiles.readOnlyHint,
      'sxf-cancel': strings.shell.dialog.cancel, 'sxf-submit': S.profiles.save,
      'set-prefs-heading': S.preferences.heading, 'pref-theme-label': S.preferences.theme, 'pref-interval-label': S.preferences.interval,
      'pref-project-label': S.preferences.defaultProject, 'pref-auto-label': S.preferences.autoRefresh, 'pref-submit': S.preferences.save,
      'set-export-heading': S.export.heading, 'exp-scopes-label': S.export.scopes, 'exp-hint': S.export.hint, 'exp-run': S.export.run,
      'set-import-heading': S.import.heading, 'imp-text-label': S.import.text, 'imp-file-label': S.import.file, 'imp-validate': S.import.validate,
      'imp-apply': S.import.apply
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    fillSelect(doc, el('pref-theme'), THEMES.map(x => [x, strings.shell.theme[x]]), 'system');
    fillSelect(doc, el('sxf-provider'), EXECUTION_PROVIDERS.map(p => [p, TV.provider[p]]), 'claude-code');
    fillSelect(doc, el('sxf-role'), AGENT_ROLES.map(r => [r, S.profiles.roles[r]]), 'analyst');
    fill(el('exp-scopes'), EXPORT_SCOPES.map(scope => h(doc, 'label', { class: 'check' },
      h(doc, 'input', { type: 'checkbox', value: scope, checked: scope !== 'memory' }), h(doc, 'span', { text: S.export.scope[scope] }))));
    render();
  }

  // ---- Rendering ------------------------------------------------------------------------

  function renderRegistry(s) {
    memos.registry(signature([s?.registry, s?.revision, ctx.has(SETTINGS_UPDATE_TOOL)]), () => {
      const R = V.registry;
      fill(el('set-registry'), h(doc, 'div', { class: 'card', dataset: { registry: s.registry } },
        h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { text: R.heading }), chip(doc, labelOf(R.source, s.registry), { registry: s.registry }, s.registry === 'invalid' ? 'bad' : '')),
        h(doc, 'p', { class: s.registry === 'invalid' ? 'note warn' : 'sub', text: labelOf(R.notes, s.registry) }),
        s.revision ? h(doc, 'p', { class: 'sub kv' }, h(doc, 'span', { text: R.revision }), h(doc, 'code', { text: s.revision })) : null,
        ctx.has(SETTINGS_UPDATE_TOOL) ? null : h(doc, 'p', { class: 'note', text: R.readOnly }),
        adminHint(s)));
    });
  }

  const adminHint = s => h(doc, 'p', { class: 'note admin kv', dataset: { hint: 'admin' } }, h(doc, 'span', { text: V.policies.adminHint }), h(doc, 'code', { text: s.adminCommand }));
  const yesNo = v => (v ? strings.shell.yes : strings.shell.no);

  function renderProjects(s) {
    const can = editable();
    memos.projects(signature([s.projects, can, ui.acting]), () => {
      const P = V.projects;
      fill(el('set-projects'), h(doc, 'ul', { class: 'cards plain' }, s.projects.map(p => h(doc, 'li', { class: 'card project', dataset: { project: p.id, active: String(p.active) } },
        h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { text: p.label }), h(doc, 'code', { class: 'handle', text: p.id }),
          chip(doc, p.active ? P.active : P.inactive, { active: String(p.active) }, p.active ? 'ok' : 'warn')),
        p.description ? h(doc, 'p', { class: 'sub', text: p.description }) : null,
        fields(doc, [
          [P.fields.roots, h(doc, 'ul', { class: 'plain' }, p.roots.map((root, i) => h(doc, 'li', {}, h(doc, 'code', { text: root }),
            chip(doc, p.rootsPresent[i] ? P.rootPresent : P.rootMissing, { present: String(Boolean(p.rootsPresent[i])) }, p.rootsPresent[i] ? 'ok' : 'warn'))))],
          [P.fields.graphify, yesNo(p.knowledge.graphify)],
          [P.fields.vault, p.knowledge.vault ? h(doc, 'code', { text: p.knowledge.vault }) : P.noVault],
          [P.fields.limits, t('settings.view.projects.limitsValue', { concurrent: p.policy.maxConcurrent, timeout: p.policy.timeoutMinutes, budget: p.policy.maxBudgetUsd.toFixed(2), turns: p.policy.maxTurns })],
          [P.fields.retentionDays, t('settings.view.projects.days', { n: p.memory.retentionDays })]
        ]),
        can ? h(doc, 'div', { class: 'actions' },
          h(doc, 'button', { type: 'button', disabled: ui.acting, dataset: { action: 'edit-project', project: p.id }, text: P.edit }),
          h(doc, 'button', { type: 'button', disabled: ui.acting, dataset: { action: 'toggle-project', project: p.id }, text: p.active ? P.deactivate : P.activate })) : null))));
      el('set-project-add').hidden = !can;
    });
  }

  function renderPolicies(s) {
    memos.policies(signature([s.projects.map(p => [p.id, p.label, p.policy, p.providers]), s.adminCommand]), () => {
      const P = V.policies;
      const status = (on, label) => chip(doc, t('settings.view.policies.state', { label, state: on ? P.enabled : P.disabled }), { enabled: String(on) }, on ? 'ok' : '');
      fill(el('set-policies'),
        h(doc, 'ul', { class: 'plain' }, s.projects.map(p => h(doc, 'li', { class: 'card policy', dataset: { project: p.id } },
          h(doc, 'strong', { text: p.label }),
          h(doc, 'div', { class: 'chips' },
            status(p.policy.readOnlyTasks, P.readOnlyTasks),
            status(p.policy.writeTasks, P.writeTasks),
            ...EXECUTION_PROVIDERS.flatMap(id => [
              status(p.providers[id].enabled, t('settings.view.policies.provider', { provider: TV.provider[id] })),
              status(p.providers[id].dataSharing, t('settings.view.policies.dataSharing', { provider: TV.provider[id] }))
            ]))))),
        adminHint(s));
    });
  }

  function renderProfiles(s) {
    const can = editable();
    memos.profiles(signature([s.agentProfiles, can, ui.acting]), () => {
      const P = V.profiles;
      fill(el('set-profiles'), s.agentProfiles.length ? h(doc, 'ul', { class: 'cards plain' }, s.agentProfiles.map(p => h(doc, 'li', { class: 'card profile', dataset: { profile: p.id, access: p.access } },
        h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { text: p.label }), h(doc, 'code', { class: 'handle', text: p.id }),
          chip(doc, labelOf(TV.access, p.access), { access: p.access }, p.access === 'write' ? 'warn' : '')),
        fields(doc, [
          [P.fields.provider, labelOf(TV.provider, p.provider)],
          [P.fields.role, labelOf(P.roles, p.role)],
          [P.fields.model, p.model ? h(doc, 'code', { text: p.model }) : P.defaultModel],
          [P.fields.projects, p.projects === null ? P.allProjects : p.projects.map(id => ctx.projectLabel(id)).join(', ')],
          [P.fields.instructions, p.instructions ? h(doc, 'span', { class: 'clamp-line', text: p.instructions }) : P.noInstructions]
        ]),
        p.access === 'write' ? h(doc, 'p', { class: 'note', text: P.writeManaged }) : null,
        can && p.access === 'read-only' ? h(doc, 'div', { class: 'actions' },
          h(doc, 'button', { type: 'button', disabled: ui.acting, dataset: { action: 'edit-profile', profile: p.id }, text: P.edit }),
          h(doc, 'button', { type: 'button', class: 'danger', disabled: ui.acting, dataset: { action: 'remove-profile', profile: p.id }, text: P.remove })) : null)))
        : h(doc, 'p', { text: P.empty }));
      el('set-profile-add').hidden = !can;
    });
  }

  function renderPreferences(s) {
    const can = editable();
    memos.prefs(signature([s.preferences, s.projects.map(p => [p.id, p.label, p.active]), can]), () => {
      const prefs = s.preferences ?? { theme: 'system', autoRefresh: true, refreshSeconds: 10, defaultProject: s.projects[0]?.id ?? '' };
      fillSelect(doc, el('pref-project'), s.projects.filter(p => p.active).map(p => [p.id, p.label]), prefs.defaultProject);
      el('pref-theme').value = prefs.theme;
      el('pref-project').value = prefs.defaultProject;
      el('pref-interval').value = String(prefs.refreshSeconds);
      el('pref-auto').checked = prefs.autoRefresh;
      for (const id of ['pref-theme', 'pref-project', 'pref-interval', 'pref-auto', 'pref-submit']) el(id).disabled = !can;
    });
  }

  function render() {
    const blocked = blocker(ctx, [SETTINGS_TOOL], strings.shell.features.settings);
    const st = state();
    const empty = blocked ?? resourceBlocker(st);
    fill(el('set-blocker'), empty ? stateCard(doc, empty) : null);
    el('set-main').hidden = Boolean(empty);
    if (empty) { for (const m of Object.values(memos)) m.reset(); return; }
    const s = st.data;
    renderRegistry(s);
    renderProjects(s);
    renderPolicies(s);
    renderProfiles(s);
    renderPreferences(s);
    el('set-export').hidden = !ctx.has(EXPORT_TOOL);
    el('set-import').hidden = !ctx.has(IMPORT_TOOL);
    el('imp-apply').disabled = ui.acting || !ui.importReport?.valid || !editable();
  }

  // ---- Updates ----------------------------------------------------------------------------

  /** Sends one confirmed change; on failure re-reads the settings to detect a revision conflict. */
  async function update(change, { title, body, label, tone = 'normal', done, errorId }) {
    const s = settings();
    if (!s || !editable() || ui.acting) return false;
    const input = { revision: s.revision, change };
    if (!SettingsUpdateInput.safeParse(input).success) { setText(el(errorId), V.errors.invalid); return false; }
    const ok = await ctx.confirm({ title, body, confirmLabel: label, tone });
    if (!ok || ctx.disposed()) return false;
    ui.acting = true;
    render();
    try {
      const data = await ctx.read(SETTINGS_UPDATE_TOOL, input, parseSettingsOutput);
      if (ctx.disposed()) return false;
      ctx.settingsChanged(data);
      ctx.message(done, 'ok');
      setText(el(errorId), '');
      return true;
    } catch (e) {
      if (ctx.disposed()) return false;
      const reread = await ctx.reload.settings();
      if (ctx.disposed()) return false;
      const conflict = reread?.status === 'ok' && reread.data.revision !== input.revision;
      const message = conflict ? V.errors.conflict : ctx.describeError(e);
      setText(el(errorId), message);
      ctx.message(message, 'error');
      return false;
    } finally {
      if (!ctx.disposed()) { ui.acting = false; render(); }
    }
  }

  const changeList = rows => h(doc, 'ul', { class: 'plain changes' }, rows.map(([k, v]) => h(doc, 'li', {}, h(doc, 'strong', { text: k }), h(doc, 'span', { text: v }))));

  // ---- Project form -------------------------------------------------------------------------

  function openProjectForm(id = null) {
    const s = settings();
    const p = id ? s.projects.find(x => x.id === id) : null;
    if (id && !p) return;
    ui.projectForm = p ? { mode: 'update', id } : { mode: 'add' };
    const P = V.projects;
    setText(el('spf-heading'), p ? t('settings.view.projects.editHeading', { label: p.label }) : P.addHeading);
    setText(el('spf-submit'), p ? P.save : P.add);
    el('spf-id').value = p?.id ?? '';
    el('spf-id').disabled = Boolean(p);
    el('spf-label').value = p?.label ?? '';
    el('spf-description').value = p?.description ?? '';
    el('spf-roots').value = p?.roots.join('\n') ?? '';
    el('spf-vault').value = p?.knowledge.vault ?? '';
    el('spf-graphify').checked = p?.knowledge.graphify ?? true;
    el('spf-concurrent').value = String(p?.policy.maxConcurrent ?? 2);
    el('spf-timeout').value = String(p?.policy.timeoutMinutes ?? 20);
    el('spf-budget').value = String(p?.policy.maxBudgetUsd ?? 2);
    el('spf-turns').value = String(p?.policy.maxTurns ?? 40);
    el('spf-retention').value = String(p?.memory.retentionDays ?? 365);
    setText(el('spf-error'), '');
    el('set-project-form').hidden = false;
    el('spf-heading').focus();
  }

  function closeProjectForm() {
    ui.projectForm = null;
    el('set-project-form').hidden = true;
    el('set-project-add').focus();
  }

  function readProjectForm() {
    const num = id => Number(el(id).value);
    const roots = el('spf-roots').value.split('\n').map(r => r.trim()).filter(Boolean);
    const vaultPath = el('spf-vault').value.trim();
    return {
      id: el('spf-id').value.trim(),
      label: el('spf-label').value.trim(),
      description: el('spf-description').value.trim(),
      roots,
      graphify: el('spf-graphify').checked,
      vault: vaultPath || null,
      limits: { maxConcurrent: num('spf-concurrent'), timeoutMinutes: num('spf-timeout'), maxBudgetUsd: num('spf-budget'), maxTurns: num('spf-turns') },
      retentionDays: num('spf-retention')
    };
  }

  async function submitProject(event) {
    event.preventDefault();
    if (!ui.projectForm) return;
    const E = V.errors;
    const f = readProjectForm();
    const fail = (text, id) => { setText(el('spf-error'), text); el(id).focus(); };
    if (ui.projectForm.mode === 'add' && !PROJECT_ID.test(f.id)) return fail(E.projectId, 'spf-id');
    if (!f.label) return fail(E.label, 'spf-label');
    if (!f.roots.length || !f.roots.every(validRoot)) return fail(E.roots, 'spf-roots');
    if (f.vault !== null && !validRoot(f.vault)) return fail(E.vault, 'spf-vault');
    const P = V.projects;
    if (ui.projectForm.mode === 'add') {
      const ok = await update({ kind: 'project-add', project: f }, {
        title: P.confirmAddTitle, label: P.add, done: t('settings.view.projects.added', { label: f.label }), errorId: 'spf-error',
        body: [changeList([[P.fields.id, f.id], [P.fields.label, f.label], [P.fields.roots, f.roots.join(', ')]]), h(doc, 'p', { text: P.confirmAddBody })]
      });
      if (ok) closeProjectForm();
      return;
    }
    // Updates send only the fields that changed.
    const p = settings().projects.find(x => x.id === ui.projectForm.id);
    if (!p) return;
    const project = { id: p.id };
    const rows = [];
    const set = (key, value, before, label, text = String(value)) => { if (JSON.stringify(value) !== JSON.stringify(before)) { project[key] = value; rows.push([label, text]); } };
    set('label', f.label, p.label, P.fields.label);
    set('description', f.description, p.description, P.fields.description);
    set('roots', f.roots, p.roots, P.fields.roots, f.roots.join(', '));
    set('graphify', f.graphify, p.knowledge.graphify, P.fields.graphify, yesNo(f.graphify));
    set('vault', f.vault, p.knowledge.vault, P.fields.vault, f.vault ?? P.noVault);
    const limits = { maxConcurrent: p.policy.maxConcurrent, timeoutMinutes: p.policy.timeoutMinutes, maxBudgetUsd: p.policy.maxBudgetUsd, maxTurns: p.policy.maxTurns };
    set('limits', f.limits, limits, P.fields.limits, t('settings.view.projects.limitsValue', { concurrent: f.limits.maxConcurrent, timeout: f.limits.timeoutMinutes, budget: f.limits.maxBudgetUsd.toFixed(2), turns: f.limits.maxTurns }));
    set('retentionDays', f.retentionDays, p.memory.retentionDays, P.fields.retentionDays);
    if (!rows.length) { setText(el('spf-error'), E.noChanges); return; }
    const ok = await update({ kind: 'project-update', project }, {
      title: t('settings.view.projects.confirmEditTitle', { label: p.label }), label: P.save, done: t('settings.view.projects.saved', { label: f.label }), errorId: 'spf-error',
      body: [changeList(rows), h(doc, 'p', { text: P.confirmEditBody })]
    });
    if (ok) closeProjectForm();
  }

  function toggleProject(id) {
    const p = settings()?.projects.find(x => x.id === id);
    if (!p) return;
    const P = V.projects;
    const activate = !p.active;
    update({ kind: 'project-update', project: { id, active: activate } }, {
      title: t(activate ? 'settings.view.projects.activateTitle' : 'settings.view.projects.deactivateTitle', { label: p.label }),
      body: activate ? P.activateBody : P.deactivateBody,
      label: activate ? P.activate : P.deactivate,
      tone: activate ? 'normal' : 'danger',
      done: t(activate ? 'settings.view.projects.activated' : 'settings.view.projects.deactivated', { label: p.label }),
      errorId: 'set-error'
    });
  }

  // ---- Profile form ---------------------------------------------------------------------------

  function openProfileForm(id = null) {
    const s = settings();
    const p = id ? s.agentProfiles.find(x => x.id === id) : null;
    if (id && (!p || p.access !== 'read-only')) return;
    ui.profileForm = p ? { mode: 'edit', id } : { mode: 'add' };
    const P = V.profiles;
    setText(el('sxf-heading'), p ? t('settings.view.profiles.editHeading', { label: p.label }) : P.addHeading);
    el('sxf-id').value = p?.id ?? '';
    el('sxf-id').disabled = Boolean(p);
    el('sxf-label').value = p?.label ?? '';
    el('sxf-provider').value = p?.provider ?? 'claude-code';
    el('sxf-role').value = p?.role ?? 'analyst';
    el('sxf-model').value = p?.model ?? '';
    el('sxf-instructions').value = p?.instructions ?? '';
    const scoped = new Set(p?.projects ?? []);
    fill(el('sxf-projects'), s.projects.map(x => h(doc, 'label', { class: 'check' },
      h(doc, 'input', { type: 'checkbox', value: x.id, checked: scoped.has(x.id) }), h(doc, 'span', { text: x.label }))));
    setText(el('sxf-error'), '');
    el('set-profile-form').hidden = false;
    el('sxf-heading').focus();
  }

  function closeProfileForm() {
    ui.profileForm = null;
    el('set-profile-form').hidden = true;
    el('set-profile-add').focus();
  }

  async function submitProfile(event) {
    event.preventDefault();
    if (!ui.profileForm) return;
    const E = V.errors;
    const P = V.profiles;
    const projects = [...el('sxf-projects').querySelectorAll('input:checked')].map(i => i.value);
    const profile = {
      id: el('sxf-id').value.trim(),
      label: el('sxf-label').value.trim(),
      provider: el('sxf-provider').value,
      role: el('sxf-role').value,
      access: 'read-only',
      model: el('sxf-model').value.trim() || null,
      instructions: el('sxf-instructions').value.trim(),
      projects: projects.length ? projects : null
    };
    const fail = (text, id) => { setText(el('sxf-error'), text); el(id).focus(); };
    if (!PROFILE_ID.test(profile.id)) return fail(E.profileId, 'sxf-id');
    if (!profile.label) return fail(E.label, 'sxf-label');
    if (profile.model !== null && !/^[A-Za-z0-9_.:-]{1,64}$/.test(profile.model)) return fail(E.model, 'sxf-model');
    const exists = settings().agentProfiles.some(x => x.id === profile.id);
    if (ui.profileForm.mode === 'add' && exists) return fail(E.profileExists, 'sxf-id');
    const ok = await update({ kind: 'profile-upsert', profile }, {
      title: ui.profileForm.mode === 'add' ? P.confirmAddTitle : t('settings.view.profiles.confirmEditTitle', { label: profile.label }),
      label: P.save, done: t('settings.view.profiles.saved', { label: profile.label }), errorId: 'sxf-error',
      body: [changeList([[P.fields.id, profile.id], [P.fields.provider, TV.provider[profile.provider]], [P.fields.role, P.roles[profile.role]],
        [P.fields.projects, profile.projects ? profile.projects.map(id => ctx.projectLabel(id)).join(', ') : P.allProjects]]), h(doc, 'p', { text: P.readOnlyHint })]
    });
    if (ok) closeProfileForm();
  }

  function removeProfile(id) {
    const p = settings()?.agentProfiles.find(x => x.id === id);
    if (!p) return;
    const P = V.profiles;
    update({ kind: 'profile-remove', id }, {
      title: t('settings.view.profiles.removeTitle', { label: p.label }), body: P.removeBody, label: P.remove, tone: 'danger',
      done: t('settings.view.profiles.removed', { label: p.label }), errorId: 'set-error'
    });
  }

  // ---- Preferences -----------------------------------------------------------------------------

  async function submitPreferences(event) {
    event.preventDefault();
    const P = V.preferences;
    const seconds = Number(el('pref-interval').value);
    if (!Number.isInteger(seconds) || seconds < 10 || seconds > 300) { setText(el('pref-error'), V.errors.interval); el('pref-interval').focus(); return; }
    const chosen = el('pref-project').value;
    const preferences = { theme: el('pref-theme').value, autoRefresh: el('pref-auto').checked, refreshSeconds: seconds, ...(chosen ? { defaultProject: chosen } : {}) };
    await update({ kind: 'preferences', preferences }, {
      title: P.confirmTitle, label: P.save, done: P.saved, errorId: 'pref-error',
      body: changeList([[P.theme, strings.shell.theme[preferences.theme]], [P.autoRefresh, yesNo(preferences.autoRefresh)],
        [P.interval, String(seconds)], ...(preferences.defaultProject ? [[P.defaultProject, ctx.projectLabel(preferences.defaultProject)]] : [])])
    });
  }

  // ---- Export and import ---------------------------------------------------------------------------

  async function runExport() {
    const scopes = [...el('exp-scopes').querySelectorAll('input:checked')].map(i => i.value);
    const X = V.export;
    if (!scopes.length) { fill(el('exp-output'), h(doc, 'p', { class: 'error', text: X.noScope })); return; }
    const input = { scopes };
    if (scopes.includes('memory')) input.project = ctx.project();
    const ok = await ctx.confirm({
      title: X.confirmTitle,
      body: [changeList([[X.scopes, scopes.map(x => X.scope[x]).join(', ')], ...(input.project ? [[X.memoryProject, ctx.projectLabel(input.project)]] : [])]), h(doc, 'p', { text: X.confirmBody })],
      confirmLabel: X.run
    });
    if (!ok || ctx.disposed()) return;
    fill(el('exp-output'), h(doc, 'p', { text: strings.shell.state.loadingTitle }));
    try {
      const data = await ctx.read(EXPORT_TOOL, input, parseExport);
      if (ctx.disposed()) return;
      ui.exported = data;
      fill(el('exp-output'), h(doc, 'div', { class: 'card', dataset: { export: data.fileName } },
        fields(doc, [[X.file, h(doc, 'code', { text: data.fileName })], [X.size, formatBytes(data.bytes)], [X.scopes, data.bundle.scopes.map(x => labelOf(X.scope, x)).join(', ')]]),
        h(doc, 'div', { class: 'actions' },
          ctx.canDownload() ? h(doc, 'button', { type: 'button', class: 'primary', dataset: { action: 'download-export' }, text: strings.shell.actions.download }) : null,
          h(doc, 'button', { type: 'button', dataset: { action: 'copy-export' }, text: strings.shell.actions.copy })),
        ctx.canDownload() ? null : h(doc, 'p', { class: 'sub', text: strings.shell.actions.noDownload }),
        h(doc, 'div', { class: 'copy-area', dataset: { copy: 'export' } })));
      ctx.message(t('settings.view.export.done', { file: data.fileName }), 'ok');
    } catch (e) {
      if (!ctx.disposed()) fill(el('exp-output'), h(doc, 'p', { class: 'error', text: ctx.describeError(e) }));
    }
  }

  function readBundle() {
    const text = el('imp-text').value.trim();
    const I = V.import;
    if (!text) return [null, I.empty];
    if (text.length > IMPORT_MAX_CHARS) return [null, I.tooLarge];
    try { return [JSON.parse(text), null]; } catch { return [null, I.invalidJson]; }
  }

  function renderImportReport() {
    const r = ui.importReport;
    const I = V.import;
    if (!r) { fill(el('imp-report')); render(); return; }
    fill(el('imp-report'), h(doc, 'div', { class: `card ${r.valid ? '' : 'invalid'}`.trim(), dataset: { valid: String(r.valid), applied: String(r.applied) } },
      h(doc, 'strong', { text: r.applied ? I.applied : r.valid ? I.valid : I.invalid }),
      changeList([[I.changes.profiles, String(r.changes.profiles)], [I.changes.preferences, yesNo(r.changes.preferences)],
        [I.changes.projectTemplates, String(r.changes.projectTemplates)], [I.changes.memory, String(r.changes.memory)]]),
      r.problems.length ? h(doc, 'ul', { class: 'problems' }, r.problems.map(p => h(doc, 'li', { class: 'error', text: p }))) : null));
    render();
  }

  async function validateImport() {
    const [bundle, error] = readBundle();
    ui.importReport = null;
    ui.importBundle = null;
    if (error) { fill(el('imp-report'), h(doc, 'p', { class: 'error', dataset: { problem: 'client' }, text: error })); render(); return; }
    fill(el('imp-report'), h(doc, 'p', { text: strings.shell.state.loadingTitle }));
    try {
      const data = await ctx.read(IMPORT_TOOL, { bundle, mode: 'validate', project: ctx.project() }, parseImport);
      if (ctx.disposed()) return;
      ui.importBundle = bundle;
      ui.importReport = data;
      renderImportReport();
    } catch (e) {
      if (!ctx.disposed()) { fill(el('imp-report'), h(doc, 'p', { class: 'error', text: ctx.describeError(e) })); render(); }
    }
  }

  async function applyImport() {
    const s = settings();
    if (!ui.importBundle || !ui.importReport?.valid || !s || ui.acting) return;
    const I = V.import;
    const c = ui.importReport.changes;
    const ok = await ctx.confirm({
      title: I.confirmTitle,
      body: [changeList([[I.changes.profiles, String(c.profiles)], [I.changes.preferences, yesNo(c.preferences)], [I.changes.projectTemplates, String(c.projectTemplates)],
        [I.changes.memory, String(c.memory)]]), h(doc, 'p', { text: I.confirmBody })],
      confirmLabel: I.apply
    });
    if (!ok || ctx.disposed()) return;
    ui.acting = true;
    render();
    try {
      const data = await ctx.read(IMPORT_TOOL, { bundle: ui.importBundle, mode: 'apply', revision: s.revision, project: ctx.project() }, parseImport);
      if (ctx.disposed()) return;
      ui.importReport = data;
      if (data.applied) { ui.importBundle = null; ctx.message(I.applied, 'ok'); }
      else ctx.message(I.notApplied, 'error');
      renderImportReport();
      ctx.reload.settings();
      ctx.reload.projects();
    } catch (e) {
      if (!ctx.disposed()) ctx.message(ctx.describeError(e), 'error');
    } finally {
      if (!ctx.disposed()) { ui.acting = false; render(); }
    }
  }

  async function readFile() {
    const file = el('imp-file').files?.[0];
    if (!file) return;
    if (file.size > IMPORT_MAX_CHARS) { fill(el('imp-report'), h(doc, 'p', { class: 'error', text: V.import.tooLarge })); return; }
    const text = typeof file.text === 'function' ? await file.text() : await new Promise((resolve, reject) => {
      const reader = new (doc.defaultView.FileReader)();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    if (ctx.disposed()) return;
    el('imp-text').value = text;
    ui.importReport = null;
    ui.importBundle = null;
    renderImportReport();
  }

  // ---- Wiring -----------------------------------------------------------------------------------------

  on(el('set-main'), 'click', event => {
    const target = event.target.closest?.('[data-action]');
    if (!target) return;
    const { action } = target.dataset;
    if (action === 'edit-project') openProjectForm(target.dataset.project);
    else if (action === 'toggle-project') toggleProject(target.dataset.project);
    else if (action === 'edit-profile') openProfileForm(target.dataset.profile);
    else if (action === 'remove-profile') removeProfile(target.dataset.profile);
    else if (action === 'download-export' && ui.exported) ctx.download({ fileName: ui.exported.fileName, mimeType: 'application/json', text: JSON.stringify(ui.exported.bundle, null, 2) });
    else if (action === 'copy-export' && ui.exported) ctx.copy(JSON.stringify(ui.exported.bundle, null, 2), el('exp-output').querySelector('[data-copy=export]'));
  });
  on(el('set-project-add'), 'click', () => openProjectForm());
  on(el('set-project-form'), 'submit', submitProject);
  on(el('spf-cancel'), 'click', closeProjectForm);
  on(el('set-profile-add'), 'click', () => openProfileForm());
  on(el('set-profile-form'), 'submit', submitProfile);
  on(el('sxf-cancel'), 'click', closeProfileForm);
  on(el('set-prefs'), 'submit', submitPreferences);
  on(el('exp-run'), 'click', runExport);
  on(el('imp-validate'), 'click', validateImport);
  on(el('imp-apply'), 'click', applyImport);
  on(el('imp-file'), 'change', () => { readFile().catch(() => { if (!ctx.disposed()) fill(el('imp-report'), h(doc, 'p', { class: 'error', text: V.import.unreadable })); }); });
  on(el('imp-text'), 'input', () => { if (ui.importReport) { ui.importReport = null; ui.importBundle = null; renderImportReport(); } });
  for (const [form, close] of [['set-project-form', closeProjectForm], ['set-profile-form', closeProfileForm]]) {
    on(el(form), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
  }

  return {
    fillStaticText,
    render,
    activate() { if (ctx.has(SETTINGS_TOOL) && state().status !== 'loading') ctx.reload.settings(); },
    refresh() { if (ctx.has(SETTINGS_TOOL)) ctx.reload.settings(); }
  };
}
