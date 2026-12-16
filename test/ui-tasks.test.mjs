// Behavioral tests of the Tasks panel, the Overview command-center summary
// and the task events in Activity (v1.0), through the simulated host with the
// contract-valid fake backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { VERSION, deferred, fakeTimers } from './ui-host.mjs';
import { TH } from './ui-fixtures/backend.mjs';
import { action, active, assertCleanText, callsOf, emptyReason, openPanel, optionKeys, optionsIn, tick, waitFor } from './ui-fixtures/helpers.mjs';

const V = strings.tasks.view;
const openTask = async (h, handle) => {
  h.click(optionsIn(h, 'tasks-list').find(o => o.dataset.key === handle));
  await waitFor(() => h.$('task-detail').dataset.status === 'ok' && h.$('task-detail').dataset.handle === handle, { message: `detail ${handle}` });
};
const detailField = (h, label) => [...h.$('task-detail-body').querySelectorAll('dt')].find(dt => dt.textContent === label)?.nextElementSibling;

test('tasks: list with state and priority filters, counts, priorities and the empty filtered state', async () => {
  const { h } = await openPanel({ tab: 'tasks' });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4, { message: 'task list' });
    const list = h.$('tasks-list').querySelector('[role=listbox]');
    assert.equal(list.getAttribute('aria-label'), V.listLabel);
    const approval = optionsIn(h, 'tasks-list').find(o => o.dataset.key === TH.APPROVAL);
    assert.equal(approval.querySelector('[data-state]').textContent, V.state['awaiting-approval']);
    assert.equal(approval.querySelector('[data-priority]').textContent, V.priority.high);
    assert.equal(approval.querySelector('[data-access=write]').textContent, V.access.write);
    assert.equal(h.text('tasks-count'), t('tasks.view.totalCount', { total: 4 }));
    assert.equal(h.text('tasks-scheduler'), t('tasks.view.scheduler', { running: 0, queued: 0, slots: 2 }));
    const stateOption = [...h.$('tasks-state').options].find(o => o.value === 'completed');
    assert.equal(stateOption.textContent, t('tasks.view.stateOption', { state: V.state.completed, count: 1 }));
    h.fillIn(h.$('tasks-state'), 'completed');
    assert.deepEqual(optionKeys(h, 'tasks-list'), [TH.DONE]);
    assert.equal(h.text('tasks-count'), t('tasks.view.shownCount', { shown: 1, total: 4 }));
    h.fillIn(h.$('tasks-state'), 'all');
    h.fillIn(h.$('tasks-priority'), 'urgent');
    assert.deepEqual(optionKeys(h, 'tasks-list'), [TH.CANCELLED]);
    h.fillIn(h.$('tasks-state'), 'running');
    assert.equal(emptyReason(h, 'tasks-list'), 'filtered');
    h.click(action(h, 'tasks-list', 'clear-task-filters'));
    assert.equal(optionsIn(h, 'tasks-list').length, 4);
    assert.equal(h.$('tasks-priority').value, 'all');
    // Keyboard: Up/Down move through the listbox, Enter opens the detail.
    const options = optionsIn(h, 'tasks-list');
    options[0].focus();
    h.key(options[0], 'ArrowDown');
    assert.equal(active(h), options[1]);
    h.key(options[1], 'Enter');
    await waitFor(() => h.$('task-detail').dataset.status === 'ok', { message: 'keyboard detail' });
    assert.equal(active(h), h.$('task-detail-title'));
    assertCleanText(h);
  } finally { await h.close(); }
});

test('tasks: detail shows instructions, limits, progress, usage, the result and findings with verified and unverified evidence', async () => {
  const { h, backend } = await openPanel({ tab: 'tasks' });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4);
    await openTask(h, TH.DONE);
    assert.deepEqual(backend.named('workspace_task_detail').at(-1).args, { project: 'woodland', task: TH.DONE });
    assert.equal(h.text('task-detail-title'), 'Audit the parser fixture');
    const F = V.fields;
    assert.equal(detailField(h, F.handle).textContent, TH.DONE);
    assert.equal(detailField(h, F.provider).textContent, V.provider['claude-code']);
    assert.equal(detailField(h, F.session).textContent, 'S-AAAAAA');
    assert.equal(detailField(h, F.revision).textContent, '0123456789ab on main', 'the analyzed revision (v1.0 host acceptance)');
    const body = h.$('task-detail-body');
    assert.match(body.textContent, /Read src\/parser\.mjs and report risky constructs\./);
    assert.match(body.textContent, new RegExp(t('tasks.view.limits.minutes', { n: 20 })));
    assert.deepEqual([...body.querySelectorAll('[data-list=progress] .kind')].map(k => k.textContent), [V.progressEvent.queued, V.progressEvent.started, V.progressEvent.completed]);
    assert.match(body.textContent, new RegExp(t('tasks.view.usage.seconds', { n: '81.5' })));
    assert.equal(body.querySelector('.md strong').textContent, 'mostly safe', 'the summary is rendered as safe Markdown');
    const findings = [...body.querySelectorAll('[data-list=findings] > li')];
    assert.deepEqual(findings.map(f => f.dataset.severity), ['high', 'low']);
    assert.equal(findings[0].querySelector('[data-severity]').textContent, V.severity.high);
    const evidence = [...body.querySelectorAll('.evidence')];
    assert.deepEqual(evidence.map(e => [e.querySelector('code').textContent, e.dataset.verified, e.querySelector('.mark').textContent]), [
      ['src/parser.mjs:L10-L20', 'true', V.evidence.verified],
      ['docs/missing-note.md', 'false', V.evidence.unverified]
    ]);
    assert.equal(h.$('task-detail-actions').children.length, 0, 'a completed task offers no action');
    // A failed task explains the policy and shows the admin CLI hint (no toggle).
    await openTask(h, TH.FAILED);
    assert.match(h.text('task-detail-body'), new RegExp(V.reasonNotes['policy-denied']));
    const hint = h.$('task-detail-body').querySelector('[data-hint=admin] code');
    assert.equal(hint.textContent, 'node admin/cli.mjs policy');
    assert.equal(h.$('task-detail-body').querySelector('input, select'), null, 'no control pretends to change a policy');
    h.key(h.$('task-detail-title'), 'Escape');
    assert.equal(h.$('task-detail').hidden, true);
    assert.equal(active(h).dataset.key, TH.FAILED, 'focus returns to the task in the list');
    assertCleanText(h);
  } finally { await h.close(); }
});

test('tasks: approve and reject are confirmed first; the app-only workspace_task_decide is called only after confirming', async () => {
  const { h, backend } = await openPanel({ tab: 'tasks' });
  try {
    assert.ok(backend.appOnly.includes('workspace_task_decide'));
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4);
    await openTask(h, TH.APPROVAL);
    assert.ok(h.text('task-detail-body').includes(V.writeApprovalNote), 'write access is explained before approval');
    const approve = action(h, 'task-detail-actions', 'approve');
    approve.focus();
    h.click(approve);
    await waitFor(() => h.dialog.open, { message: 'dialog' });
    assert.equal(h.dialog.title(), V.actions.approveTitle);
    assert.match(h.dialog.body(), /Refactor the loader fixture/);
    assert.equal(h.$('dialog').getAttribute('role'), 'alertdialog');
    assert.equal(h.$('dialog').getAttribute('aria-modal'), 'true');
    assert.equal(h.$('shell').hasAttribute('inert'), true, 'the rest of the panel is inert');
    assert.equal(active(h), h.$('dialog-cancel'), 'the safe choice has the focus');
    await tick(20);
    assert.equal(backend.named('workspace_task_decide').length, 0, 'nothing is called while the dialog is open');
    h.dialog.cancel();
    await tick(20);
    assert.equal(h.dialog.open, false);
    assert.equal(h.$('shell').hasAttribute('inert'), false);
    assert.equal(backend.named('workspace_task_decide').length, 0, 'cancel calls nothing');
    assert.equal(active(h), approve, 'focus returns to the button');
    // Escape also cancels.
    h.click(action(h, 'task-detail-actions', 'reject'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.$('dialog-confirm').dataset.tone, 'danger');
    h.key(h.$('dialog'), 'Escape');
    await tick(20);
    assert.equal(h.dialog.open, false);
    assert.equal(backend.named('workspace_task_decide').length, 0);
    // Confirming approves.
    h.click(action(h, 'task-detail-actions', 'approve'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_task_decide');
    assert.deepEqual(backend.named('workspace_task_decide')[0].args, { project: 'woodland', task: TH.APPROVAL, decision: 'approve' });
    await waitFor(() => h.$('task-detail').dataset.state === 'completed', { message: 'approved detail' });
    assert.equal(h.text('message'), t('tasks.view.actions.approved', { handle: TH.APPROVAL }));
    assert.equal(action(h, 'task-detail-actions', 'approve'), null, 'no approval for a decided task');
    await waitFor(() => optionsIn(h, 'tasks-list').find(o => o.dataset.key === TH.APPROVAL)?.dataset.state === 'completed', { message: 'list reloaded' });
  } finally { await h.close(); }
});

test('tasks: rejecting a write task and cancelling a running one, each confirmed', async () => {
  const { h, backend } = await openPanel({ tab: 'tasks', backend: { running: true } });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 5);
    await openTask(h, TH.APPROVAL);
    h.click(action(h, 'task-detail-actions', 'reject'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.actions.rejectTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_task_decide');
    assert.equal(backend.named('workspace_task_decide')[0].args.decision, 'reject');
    await waitFor(() => h.$('task-detail').dataset.state === 'rejected', { message: 'rejected' });
    await openTask(h, TH.RUNNING);
    h.click(action(h, 'task-detail-actions', 'cancel-task'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.text('dialog-cancel'), V.actions.keep, 'the cancel button of this dialog is unambiguous');
    h.dialog.cancel();
    await tick(20);
    assert.equal(backend.named('workspace_task_cancel').length, 0);
    h.click(action(h, 'task-detail-actions', 'cancel-task'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_task_cancel');
    assert.deepEqual(backend.named('workspace_task_cancel')[0].args, { project: 'woodland', task: TH.RUNNING });
    await waitFor(() => h.$('task-detail').dataset.state === 'cancelled', { message: 'cancelled' });
  } finally { await h.close(); }
});

test('tasks: the create form validates, explains policy limits with the admin hint, confirms and calls workspace_task_create', async () => {
  const { h, backend } = await openPanel({ tab: 'tasks' });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4);
    await waitFor(() => h.view.state.projects !== null && backend.named('workspace_settings').length > 0, { message: 'registry and settings' });
    h.click(h.$('tasks-new'));
    assert.equal(h.$('task-form').hidden, false);
    assert.equal(h.$('tasks-main').hidden, true);
    assert.equal(active(h), h.$('task-form-title'));
    assert.equal(h.$('tf-project').value, 'woodland');
    // Woodland: write tasks and Codex are not allowed by policy.
    const write = [...h.$('tf-access').options].find(o => o.value === 'write');
    assert.equal(write.disabled, true);
    assert.equal(write.textContent, t('tasks.view.create.notAllowed', { label: V.access.write }));
    assert.equal([...h.$('tf-provider').options].find(o => o.value === 'codex').disabled, true);
    const policy = h.$('tf-policy');
    assert.ok(policy.querySelector('[data-policy=write-disabled]'));
    assert.ok(policy.querySelector('[data-policy=provider-codex]'));
    assert.equal(policy.querySelector('[data-hint=admin] code').textContent, 'node admin/cli.mjs policy');
    assert.equal(h.$('task-form').querySelectorAll('input[type=checkbox][id*=write], [data-action=enable-write]').length, 0, 'no fake policy toggle');
    // Profiles come from the settings.
    assert.ok([...h.$('tf-profile').options].some(o => o.value === 'analyst'));
    // Validation before any call.
    h.submit(h.$('task-form'));
    assert.equal(h.text('tf-error'), V.create.errors.title);
    assert.equal(h.dialog.open, false);
    h.fillIn(h.$('tf-title'), 'Map the cache fixture');
    h.submit(h.$('task-form'));
    assert.equal(h.text('tf-error'), V.create.errors.instructions);
    h.fillIn(h.$('tf-instructions'), 'List every caller of cache.mjs.');
    h.fillIn(h.$('tf-kind'), 'research');
    h.fillIn(h.$('tf-priority'), 'high');
    h.fillIn(h.$('tf-profile'), 'researcher');
    h.fillIn(h.$('tf-depends').querySelector(`input[value="${TH.DONE}"]`), true);
    h.fillIn(h.$('tf-context').querySelector(`input[value="${TH.DONE}"]`), true);
    h.fillIn(h.$('tf-memory'), true);
    h.submit(h.$('task-form'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.create.confirmTitle);
    assert.match(h.dialog.body(), /Map the cache fixture/);
    h.dialog.cancel();
    await tick(20);
    assert.equal(backend.named('workspace_task_create').length, 0, 'cancelled: nothing created');
    h.submit(h.$('task-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_task_create');
    assert.deepEqual(backend.named('workspace_task_create')[0].args, {
      project: 'woodland', title: 'Map the cache fixture', instructions: 'List every caller of cache.mjs.', kind: 'research', access: 'read-only', priority: 'high',
      dependsOn: [TH.DONE], contextFrom: [TH.DONE], includeMemory: true, profile: 'researcher'
    });
    await waitFor(() => h.$('task-form').hidden && h.$('task-detail').dataset.handle === 'T-FFFFFFFF', { message: 'created task shown' });
    assert.equal(h.text('message'), t('tasks.view.create.created', { handle: 'T-FFFFFFFF', project: 'Woodland' }));
    await waitFor(() => optionKeys(h, 'tasks-list').includes('T-FFFFFFFF'), { message: 'list reloaded' });
    // Airlock allows write tasks: the option is enabled and the write note appears.
    h.click(h.$('tasks-new'));
    h.fillIn(h.$('tf-project'), 'airlock');
    const write2 = [...h.$('tf-access').options].find(o => o.value === 'write');
    assert.equal(write2.disabled, false);
    h.fillIn(h.$('tf-access'), 'write');
    assert.ok(h.text('tf-policy').includes(V.create.writeNote));
    assert.match(h.text('tf-depends'), new RegExp(V.create.otherProject), 'dependencies only for the selected project');
    h.key(h.$('task-form'), 'Escape');
    assert.equal(h.$('task-form').hidden, true);
    assertCleanText(h);
  } finally { await h.close(); }
});

test('tasks: a server error from create is shown in the form and nothing is selected', async () => {
  const { h } = await openPanel({ tab: 'tasks', backend: { overrides: { workspace_task_create: () => { throw new Error('/Users/private/secret'); } } } });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4);
    h.click(h.$('tasks-new'));
    h.fillIn(h.$('tf-title'), 'Will fail');
    h.fillIn(h.$('tf-instructions'), 'Anything.');
    h.submit(h.$('task-form'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await waitFor(() => h.text('tf-error') === strings.errors.internal, { message: 'form error' });
    assert.equal(h.$('task-form').hidden, false, 'the form keeps its values');
    assert.equal(h.$('tf-title').value, 'Will fail');
    assert.doesNotMatch(h.window.document.body.textContent, /\/Users\/private/);
  } finally { await h.close(); }
});

test('tasks: polling while tasks are active is single-flight, visibility-aware and released on teardown', async () => {
  const timers = fakeTimers();
  let gate = null;
  let running = true;
  const { h, backend } = await openPanel({
    timers, tab: 'tasks',
    backend: {
      running: true,
      overrides: {
        async workspace_tasks(args, b) {
          if (gate) await gate.promise;
          const tasks = b.state.tasks.woodland.filter(x => running || x.state !== 'running');
          const counts = Object.fromEntries(['awaiting-approval', 'queued', 'blocked', 'running', 'completed', 'failed', 'cancelled', 'rejected', 'interrupted'].map(s => [s, tasks.filter(x => x.state === s).length]));
          return {
            project: 'woodland', projectLabel: 'Woodland', observedAt: new Date().toISOString(), app: { name: 'agent-workspace', version: VERSION },
            tasks: tasks.map(x => ({ handle: x.handle, title: x.title, kind: x.kind, provider: x.provider, profile: x.profile, access: x.access, priority: x.priority, state: x.state, stateReason: x.stateReason, createdAt: x.createdAt, updatedAt: x.updatedAt, startedAt: x.startedAt, finishedAt: x.finishedAt, createdBy: x.createdBy, dependsOn: x.dependsOn, resultStatus: x.resultStatus })),
            truncated: false, counts, scheduler: { running: counts.running, queued: 0, slots: 2, executionAvailable: true }
          };
        }
      }
    }
  });
  const polls = () => timers.delays().filter(ms => ms === 5000).length;
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 5 && h.view.state.inflight === null, { message: 'tasks with a running one' });
    assert.equal(polls(), 1, 'a task poll is armed while a task runs');
    assert.equal(h.text('auto-status'), t('autoRefresh.everyWithTasks', { seconds: 10, taskSeconds: 5 }));
    const before = backend.named('workspace_tasks').length;
    gate = deferred();
    assert.equal(timers.fire(5000), 1);
    await callsOf(backend, 'workspace_tasks', before + 1, 'poll');
    assert.equal(polls(), 0, 'no second poll while one is in flight');
    h.view.taskPoll.arm();
    assert.equal(polls(), 0, 'arming while a read runs is refused');
    gate.resolve();
    gate = null;
    await waitFor(() => polls() === 1, { message: 're-armed' });
    assert.equal(backend.named('workspace_tasks').length, before + 1, 'exactly one read per poll');
    h.setVisibility('hidden');
    assert.equal(polls(), 0, 'paused while hidden');
    h.setVisibility('visible');
    assert.equal(polls(), 1);
    // When nothing is active any more, polling stops.
    running = false;
    timers.fire(5000);
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4, { message: 'running task gone' });
    assert.equal(polls(), 0, 'no poll without active tasks');
    running = true;
    timers.fire(10000);
    await waitFor(() => polls() === 1 && h.view.state.inflight === null, { message: 'poll after the refresh cycle found an active task' });
    await h.bridge.teardownResource({});
    assert.equal(timers.active.size, 0, 'teardown clears the task poll');
  } finally { await h.close(); }
});

test('tasks: a task list that fails validation is rejected before rendering and clears stale tasks', async () => {
  let bad = false;
  const { h } = await openPanel({
    tab: 'tasks',
    interceptTool: async (params, forward) => (bad && params.name === 'workspace_tasks'
      ? { content: [], structuredContent: { project: 'woodland', projectLabel: 'Woodland', observedAt: new Date().toISOString(), app: { name: 'agent-workspace', version: VERSION }, tasks: [{ handle: 'T-AAAAAAAA', title: 'SECRET-TASK', prompt: 'x' }], truncated: false, counts: {}, scheduler: { running: 0, queued: 0, slots: 1, executionAvailable: true } } }
      : forward())
  });
  try {
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4);
    bad = true;
    await h.view.refresh();
    await waitFor(() => emptyReason(h, 'tasks-list') === 'error', { message: 'error state' });
    assert.match(h.text('tasks-list'), new RegExp(strings.status.unrecognized));
    assert.doesNotMatch(h.window.document.body.textContent, /SECRET-TASK/);
    assert.equal(h.text('message'), t('shell.status.partFailed', { part: strings.shell.features.tasks, message: strings.status.unrecognized }));
    assert.equal(h.view.auto.failures, 1, 'a failed part backs off the automatic refresh');
  } finally { await h.close(); }
});

test('activity: task lifecycle events come from the task timestamps and open the task', async () => {
  const { h } = await openPanel({ tab: 'activity' });
  try {
    await waitFor(() => h.$('activity-tasks').querySelectorAll('.event').length > 0, { message: 'task events' });
    assert.equal(h.$('activity-tasks-section').hidden, false);
    assert.equal(h.text('activity-tasks-heading'), V.events.heading);
    const events = [...h.$('activity-tasks').querySelectorAll('.event')];
    // Fixture: 4 created + 2 started + 3 finished (the task awaiting approval never started), newest first.
    assert.equal(events.length, 9);
    const times = events.map(e => Date.parse(e.querySelector('time').getAttribute('datetime')));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
    assert.ok(events.some(e => e.querySelector('.kind').textContent === t('tasks.view.events.finished', { state: V.state.failed })));
    h.click(events[0].querySelector('[data-action=open-task]'));
    assert.equal(h.view.state.tab, 'tasks');
    await waitFor(() => h.$('task-detail').dataset.status === 'ok', { message: 'task opened from activity' });
  } finally { await h.close(); }
});

test('overview: real counts for agents, tasks, approvals and memory proposals; providers; quick actions that exist', async () => {
  const { h } = await openPanel();
  try {
    await waitFor(() => h.$('ov-summary').querySelector('[data-metric=proposals]')?.dataset.known === 'true', { message: 'summary' });
    const metric = key => h.$('ov-summary').querySelector(`[data-metric=${key}] .metric`).textContent;
    assert.deepEqual(['agents-running', 'tasks-running', 'tasks-waiting', 'approvals', 'proposals'].map(metric), ['0', '0', '0', '1', '2']);
    assert.deepEqual([...h.$('ov-tasks').querySelectorAll('[data-list=task-counts] .chip')].map(c => c.dataset.state).sort(), ['awaiting-approval', 'cancelled', 'completed', 'failed']);
    await waitFor(() => h.$('ov-providers').querySelectorAll('[data-provider]').length === 6, { message: 'providers' });
    assert.equal(h.$('ov-providers').querySelector('[data-provider=codex] [data-pstate]').textContent, strings.integrations.view.state['requires-authorization']);
    const actions = [...h.$('ov-actions').querySelectorAll('button')].map(b => b.dataset.action);
    assert.deepEqual(actions, ['new-task', 'review-approvals', 'review-proposals', 'open-tasks', 'open-knowledge', 'open-integrations']);
    h.click(action(h, 'ov-actions', 'review-approvals'));
    assert.equal(h.view.state.tab, 'tasks');
    assert.equal(h.$('tasks-state').value, 'awaiting-approval');
    assert.deepEqual(optionKeys(h, 'tasks-list'), [TH.APPROVAL]);
    h.view.selectTab('overview');
    h.click(action(h, 'ov-actions', 'new-task'));
    assert.equal(h.view.state.tab, 'tasks');
    assert.equal(h.$('task-form').hidden, false);
    assertCleanText(h);
  } finally { await h.close(); }
});

test('tasks: loading and empty states are explicit (no sample data)', async () => {
  const gate = deferred();
  let hold = false;
  const { h, backend } = await openPanel({
    tab: 'tasks', project: 'airlock',
    backend: { gates: {}, overrides: {} },
    interceptTool: async (params, forward) => { if (hold && params.name === 'workspace_tasks') await gate.promise; return forward(); }
  });
  try {
    await waitFor(() => emptyReason(h, 'tasks-list') === 'no-tasks', { message: 'empty project' });
    assert.match(h.text('tasks-list'), new RegExp(V.empty.title));
    assert.ok(action(h, 'tasks-list', 'new-task'), 'the empty state offers the existing create action');
    hold = true;
    const switching = h.view.selectProject('woodland');
    await waitFor(() => emptyReason(h, 'tasks-list') === 'loading', { message: 'loading state' });
    assert.match(h.text('tasks-list'), new RegExp(strings.shell.state.loadingTitle));
    gate.resolve();
    await switching;
    await waitFor(() => optionsIn(h, 'tasks-list').length === 4, { message: 'loaded' });
    assert.equal(backend.named('workspace_tasks').at(-1).args.project, 'woodland');
  } finally { await h.close(); }
});
