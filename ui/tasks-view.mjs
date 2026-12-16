// Tasks panel (v1.0): task list with state and priority filters, task detail
// (instructions, limits, progress, result, findings with evidence, usage),
// the create form, cancellation and owner approval.
//
// Reads go through single-flight resources (ui/kit.mjs); the list itself is
// owned by the controller because the refresh cycle and the task poller keep
// it current. Every action that changes state is confirmed in the dialog
// first: workspace_task_create, workspace_task_cancel and the app-only
// workspace_task_decide are called only after the owner confirms.
// Policies that the panel cannot change (write tasks, providers) are
// explained with the admin CLI hint; there is no toggle for them here.
import { strings, t } from '../i18n/en.mjs';
import {
  LIMITS, PRIORITIES, TASK_CANCEL_TOOL, TASK_CREATE_TOOL, TASK_DECIDE_TOOL, TASK_DETAIL_TOOL, TASK_KINDS, TASK_STATES, TASKS_TOOL,
  TERMINAL_STATES, TaskCreateInput, parseTaskOutput
} from '../shared/tasks-contract.mjs';
import { ACCESS_LEVELS, EXECUTION_PROVIDERS } from '../shared/workspace-contract.mjs';
import { chip, fields, fill, fillSelect, formatDateTime, formatShort, h, memo, setText, signature } from './dom.mjs';
import { blocker, createResource, labelOf, pager, renderListbox, resourceBlocker, stateCard, wireListbox } from './kit.mjs';
import { renderMarkdown } from './markdown.mjs';

export const TASK_PAGE = 30;
export const EVENTS_PAGE = 50;
export const ACTIVE_STATES = Object.freeze(['running', 'queued', 'blocked']);
const OPEN_STATES = TASK_STATES.filter(s => !TERMINAL_STATES.includes(s));

const V = strings.tasks.view;

export const taskStateLabel = state => labelOf(V.state, state);
export const isActiveTask = task => ACTIVE_STATES.includes(task.state);

export function createTasksPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const ui = {
    filter: { state: 'all', priority: 'all' },
    page: pager(TASK_PAGE),
    events: pager(EVENTS_PAGE),
    selected: null,
    acting: false,
    formOpen: false
  };
  const listMemo = memo();
  const detailMemo = memo();
  const eventsMemo = memo();
  const detail = createResource({ describe: ctx.describeError, onChange: () => renderDetail() });

  const tasksState = () => ctx.resources.tasks.state;
  const tasksData = () => (tasksState().status === 'ok' ? tasksState().data : null);
  const stateChip = task => chip(doc, taskStateLabel(task.state), { state: task.state });
  const priorityChip = p => chip(doc, labelOf(V.priority, p), { priority: p });

  // ---- Static text --------------------------------------------------------

  function fillStaticText() {
    const S = V;
    const map = {
      'tasks-state-label': S.filterState, 'tasks-priority-label': S.filterPriority, 'tasks-new': S.newTask,
      'task-detail-close': strings.detail.close, 'tasks-more': strings.shell.actions.more,
      'task-form-title': S.create.heading, 'tf-project-label': S.create.project, 'tf-title-label': S.create.title,
      'tf-instructions-label': S.create.instructions, 'tf-kind-label': S.create.kind, 'tf-provider-label': S.create.provider,
      'tf-profile-label': S.create.profile, 'tf-access-label': S.create.access, 'tf-priority-label': S.create.priority,
      'tf-depends-label': S.create.dependsOn, 'tf-context-label': S.create.contextFrom, 'tf-memory-label': S.create.includeMemory,
      'tf-submit': S.create.submit, 'tf-cancel': strings.shell.dialog.cancel,
      'activity-tasks-heading': S.events.heading, 'activity-tasks-more': strings.shell.actions.more
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('tf-instructions').setAttribute('placeholder', S.create.instructionsPlaceholder);
    fillSelect(doc, el('tasks-priority'), [['all', S.allPriorities], ...PRIORITIES.map(p => [p, V.priority[p]])]);
    fillStateFilter();
    fillSelect(doc, el('tf-kind'), TASK_KINDS.map(k => [k, V.kind[k]]), 'analysis');
    fillSelect(doc, el('tf-priority'), PRIORITIES.map(p => [p, V.priority[p]]), 'normal');
    render();
  }

  function fillStateFilter() {
    const counts = tasksData()?.counts ?? {};
    fillSelect(doc, el('tasks-state'), [['all', V.allStates], ...TASK_STATES.map(s => [s, Number.isInteger(counts[s]) ? t('tasks.view.stateOption', { state: V.state[s], count: counts[s] }) : V.state[s]])]);
  }

  // ---- List -----------------------------------------------------------------

  function visibleTasks(data) {
    const { state, priority } = ui.filter;
    return data.tasks.filter(task => (state === 'all' || task.state === state) && (priority === 'all' || task.priority === priority));
  }

  function renderList() {
    const container = el('tasks-list');
    const blocked = blocker(ctx, [TASKS_TOOL], strings.shell.features.tasks);
    el('tasks-new').hidden = Boolean(blocked) || !ctx.has(TASK_CREATE_TOOL);
    const state = tasksState();
    const key = signature([blocked, state.status, state.error, state.data, ui.filter, ui.page.visible, ui.selected]);
    listMemo(key, () => {
      fillStateFilter();
      el('tasks-more').hidden = true;
      const empty = blocked ?? resourceBlocker(state);
      if (empty) {
        fill(container, stateCard(doc, empty));
        setText(el('tasks-count'), '');
        setText(el('tasks-scheduler'), '');
        fill(el('tasks-notes'));
        return;
      }
      const data = state.data;
      const sch = data.scheduler;
      setText(el('tasks-scheduler'), t('tasks.view.scheduler', { running: sch.running, queued: sch.queued, slots: sch.slots }));
      fill(el('tasks-notes'),
        sch.executionAvailable ? null : h(doc, 'p', { class: 'note warn', dataset: { note: 'no-execution' }, text: V.noExecution }),
        data.truncated ? h(doc, 'p', { class: 'note', text: t('tasks.view.truncated', { count: data.tasks.length }) }) : null);
      const list = visibleTasks(data);
      if (!data.tasks.length) {
        fill(container, stateCard(doc, ['no-tasks', V.empty.title, V.empty.body],
          ctx.has(TASK_CREATE_TOOL) ? h(doc, 'button', { type: 'button', dataset: { action: 'new-task' }, text: V.newTask }) : null));
        setText(el('tasks-count'), '');
        return;
      }
      if (!list.length) {
        fill(container, stateCard(doc, ['filtered', V.empty.filteredTitle, V.empty.filteredBody],
          h(doc, 'button', { type: 'button', dataset: { action: 'clear-task-filters' }, text: strings.agents.empty.clearFilters })));
        setText(el('tasks-count'), t('tasks.view.shownCount', { shown: 0, total: data.tasks.length }));
        return;
      }
      const shown = list.slice(0, ui.page.visible);
      renderListbox(doc, container, {
        label: V.listLabel,
        selected: ui.selected,
        items: shown.map(task => ({
          key: task.handle,
          dataset: { state: task.state, priority: task.priority },
          children: [
            h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { class: 'name', text: task.title }), h(doc, 'code', { class: 'handle', text: task.handle })),
            h(doc, 'span', { class: 'chips' },
              stateChip(task), priorityChip(task.priority),
              chip(doc, labelOf(V.kind, task.kind), { kind: task.kind }),
              chip(doc, labelOf(V.provider, task.provider), { provider: task.provider }),
              task.access === 'write' ? chip(doc, V.access.write, { access: 'write' }, 'warn') : null,
              task.resultStatus ? chip(doc, labelOf(V.resultStatus, task.resultStatus), { result: task.resultStatus }) : null),
            h(doc, 'span', { class: 'sub', text: t('tasks.view.updatedAt', { time: formatShort(task.updatedAt) }) })
          ]
        }))
      });
      el('tasks-more').hidden = list.length <= shown.length;
      setText(el('tasks-count'), list.length === data.tasks.length ? t('tasks.view.totalCount', { total: list.length }) : t('tasks.view.shownCount', { shown: list.length, total: data.tasks.length }));
    });
  }

  // ---- Detail ---------------------------------------------------------------

  function open(handle, { focus = false } = {}) {
    if (!ctx.has(TASK_DETAIL_TOOL)) return;
    ui.selected = handle;
    const project = ctx.project();
    listMemo.reset();
    renderList();
    loadDetail(project, handle);
    if (focus) el('task-detail-title').focus();
  }

  function loadDetail(project, handle) {
    return detail.load(`${project}:${handle}`, signal => ctx.read(TASK_DETAIL_TOOL, { project, task: handle }, parseTaskOutput, signal, project).then(data => {
      if (data.task.handle !== handle) throw new ctx.ViewError(strings.status.mismatchedResult);
      return data;
    }));
  }

  function closeDetail() {
    const handle = ui.selected;
    ui.selected = null;
    detail.reset();
    listMemo.reset();
    renderList();
    const option = [...el('tasks-list').querySelectorAll('[role=option]')].find(o => o.dataset.key === handle);
    if (option) option.focus();
  }

  function renderDetail() {
    const aside = el('task-detail');
    const state = detail.state;
    const key = signature([state.status, state.error, state.data, ui.acting, ui.selected, ctx.has(TASK_DECIDE_TOOL), ctx.has(TASK_CANCEL_TOOL), ctx.adminCommand()]);
    detailMemo(key, () => {
      if (!ui.selected || state.status === 'idle') {
        aside.hidden = true;
        el('tasks-layout').classList.remove('has-detail');
        fill(el('task-detail-body'));
        fill(el('task-detail-actions'));
        setText(el('task-detail-title'), '');
        return;
      }
      aside.hidden = false;
      el('tasks-layout').classList.add('has-detail');
      aside.dataset.status = state.status;
      aside.dataset.handle = ui.selected;
      const summary = tasksData()?.tasks.find(x => x.handle === ui.selected);
      if (state.status !== 'ok') {
        setText(el('task-detail-title'), summary?.title ?? ui.selected);
        fill(el('task-detail-actions'));
        fill(el('task-detail-body'), state.status === 'error' ? h(doc, 'p', { class: 'error', text: state.error }) : h(doc, 'p', { text: strings.shell.state.loadingTitle }));
        return;
      }
      const task = state.data.task;
      setText(el('task-detail-title'), task.title);
      aside.dataset.state = task.state;
      fill(el('task-detail-actions'), detailActions(task));
      fill(el('task-detail-body'), detailBody(task));
    });
  }

  function detailActions(task) {
    const A = V.actions;
    const busy = ui.acting;
    const out = [];
    if (task.state === 'awaiting-approval' && ctx.has(TASK_DECIDE_TOOL)) {
      out.push(h(doc, 'button', { type: 'button', class: 'primary', disabled: busy, dataset: { action: 'approve' }, text: A.approve }));
      out.push(h(doc, 'button', { type: 'button', class: 'danger', disabled: busy, dataset: { action: 'reject' }, text: A.reject }));
    }
    if (OPEN_STATES.includes(task.state) && ctx.has(TASK_CANCEL_TOOL)) {
      out.push(h(doc, 'button', { type: 'button', disabled: busy, dataset: { action: 'cancel-task' }, text: A.cancel }));
    }
    return out;
  }

  const time = iso => (iso ? formatDateTime(iso) : V.notRecorded);
  const taskLink = handle => h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-task', handle }, text: handle });

  function reasonNote(task) {
    const notes = [];
    const R = V.reasonNotes;
    if (Object.hasOwn(R, task.stateReason)) notes.push(h(doc, 'p', { class: 'note', dataset: { reason: task.stateReason }, text: R[task.stateReason] }));
    if (task.stateReason === 'policy-denied' || task.stateReason === 'provider-unavailable') notes.push(adminHint());
    if (task.state === 'awaiting-approval' && task.access === 'write') notes.push(h(doc, 'p', { class: 'note warn', text: V.writeApprovalNote }));
    return notes;
  }

  function adminHint() {
    const command = ctx.adminCommand();
    return command
      ? h(doc, 'p', { class: 'note admin kv', dataset: { hint: 'admin' } }, h(doc, 'span', { text: V.policy.adminHint }), h(doc, 'code', { text: command }))
      : h(doc, 'p', { class: 'note admin', dataset: { hint: 'admin' }, text: V.policy.adminHintGeneric });
  }

  function detailBody(task) {
    const F = V.fields;
    const usage = task.usage;
    const result = task.result;
    return [
      fields(doc, [
        [F.handle, h(doc, 'code', { text: task.handle })],
        [F.state, h(doc, 'span', { class: 'chips' }, stateChip(task), task.stateReason !== 'none' ? chip(doc, labelOf(V.reason, task.stateReason), { reason: task.stateReason }) : null)],
        [F.kind, labelOf(V.kind, task.kind)],
        [F.provider, labelOf(V.provider, task.provider)],
        [F.profile, task.profile ? h(doc, 'code', { text: task.profile }) : V.defaultProfile],
        [F.access, labelOf(V.access, task.access)],
        [F.priority, priorityChip(task.priority)],
        [F.createdBy, labelOf(V.createdBy, task.createdBy)],
        [F.created, time(task.createdAt)],
        [F.approved, task.approvedAt ? time(task.approvedAt) : null],
        [F.started, time(task.startedAt)],
        [F.finished, time(task.finishedAt)],
        [F.dependsOn, task.dependsOn.length ? h(doc, 'span', { class: 'chips' }, task.dependsOn.map(taskLink)) : V.none],
        [F.contextFrom, task.contextFrom.length ? h(doc, 'span', { class: 'chips' }, task.contextFrom.map(taskLink)) : V.none],
        [F.includeMemory, task.includeMemory ? strings.shell.yes : strings.shell.no],
        [F.session, task.session ? h(doc, 'code', { text: task.session }) : null],
        [F.revision, revisionLabel(doc, task.revision)]
      ]),
      reasonNote(task),
      h(doc, 'h3', { text: V.instructionsHeading }),
      h(doc, 'pre', { class: 'card text', text: task.instructions }),
      h(doc, 'h3', { text: V.limitsHeading }),
      fields(doc, [
        [V.limits.timeout, t('tasks.view.limits.minutes', { n: task.limits.timeoutMinutes })],
        [V.limits.budget, t('tasks.view.limits.usd', { n: task.limits.maxBudgetUsd.toFixed(2) })],
        [V.limits.turns, String(task.limits.maxTurns)]
      ]),
      h(doc, 'h3', { text: V.progressHeading }),
      task.progress.length
        ? h(doc, 'ol', { class: 'timeline', dataset: { list: 'progress' } }, task.progress.map(p => h(doc, 'li', { class: 'event' },
          h(doc, 'time', { datetime: p.at, text: formatShort(p.at) }), h(doc, 'span', { class: 'kind', text: labelOf(V.progressEvent, p.event) }))))
        : h(doc, 'p', { text: V.progressEmpty }),
      h(doc, 'h3', { text: V.usageHeading }),
      fields(doc, [
        [V.usage.cost, usage.costUsd === null ? V.notRecorded : t('tasks.view.limits.usd', { n: usage.costUsd.toFixed(2) })],
        [V.usage.duration, usage.durationMs === null ? V.notRecorded : t('tasks.view.usage.seconds', { n: (usage.durationMs / 1000).toFixed(1) })],
        [V.usage.turns, usage.turns === null ? V.notRecorded : String(usage.turns)]
      ]),
      h(doc, 'h3', { text: V.resultHeading }),
      result ? resultBlock(doc, result) : h(doc, 'p', { dataset: { empty: 'no-result' }, text: TERMINAL_STATES.includes(task.state) ? V.noResult : V.resultPending })
    ];
  }

  // ---- Actions ----------------------------------------------------------------

  function taskSummary(task) {
    const F = V.fields;
    return fields(doc, [
      [F.task, h(doc, 'span', {}, h(doc, 'strong', { text: task.title }), h(doc, 'code', { class: 'handle', text: task.handle }))],
      [F.provider, labelOf(V.provider, task.provider)],
      [F.access, labelOf(V.access, task.access)],
      [F.kind, labelOf(V.kind, task.kind)]
    ]);
  }

  async function act(kind) {
    const task = detail.state.data?.task;
    if (!task || ui.acting) return;
    const project = ctx.project();
    const A = V.actions;
    const config = {
      approve: { tool: TASK_DECIDE_TOOL, args: { project, task: task.handle, decision: 'approve' }, title: A.approveTitle, body: task.access === 'write' ? V.writeApprovalNote : A.approveBody, label: A.approve, tone: 'normal', done: 'tasks.view.actions.approved' },
      reject: { tool: TASK_DECIDE_TOOL, args: { project, task: task.handle, decision: 'reject' }, title: A.rejectTitle, body: A.rejectBody, label: A.reject, tone: 'danger', done: 'tasks.view.actions.rejected' },
      'cancel-task': { tool: TASK_CANCEL_TOOL, args: { project, task: task.handle }, title: A.cancelTitle, body: A.cancelBody, label: A.cancel, cancelLabel: A.keep, tone: 'danger', done: 'tasks.view.actions.cancelled' }
    }[kind];
    const ok = await ctx.confirm({ title: config.title, body: [taskSummary(task), h(doc, 'p', { text: config.body })], confirmLabel: config.label, cancelLabel: config.cancelLabel, tone: config.tone });
    if (!ok || ctx.disposed() || detail.state.data?.task.handle !== task.handle) return;
    ui.acting = true;
    renderDetail();
    try {
      const data = await ctx.read(config.tool, config.args, parseTaskOutput, undefined, project);
      if (ctx.disposed()) return;
      if (data.task.handle !== task.handle) throw new ctx.ViewError(strings.status.mismatchedResult);
      if (ui.selected === task.handle && project === ctx.project()) detail.put(`${project}:${task.handle}`, data);
      ctx.message(t(config.done, { handle: task.handle }), 'ok');
      // The action buttons were replaced: keep the focus in the detail.
      el('task-detail-title').focus();
    } catch (e) {
      if (ctx.disposed()) return;
      ctx.message(ctx.describeError(e), 'error');
    } finally {
      if (!ctx.disposed()) {
        ui.acting = false;
        renderDetail();
        ctx.reload.tasks();
      }
    }
  }

  // ---- Create form ---------------------------------------------------------------

  function formProject() { return el('tf-project').value || ctx.project(); }

  function openForm() {
    if (!ctx.has(TASK_CREATE_TOOL)) return;
    ui.formOpen = true;
    el('task-form').hidden = false;
    el('tasks-main').hidden = true;
    fillSelect(doc, el('tf-project'), ctx.projects().map(p => [p.id, p.label]), ctx.project());
    el('tf-project').value = ctx.project();
    el('tf-title').value = '';
    el('tf-instructions').value = '';
    el('tf-kind').value = 'analysis';
    el('tf-priority').value = 'normal';
    el('tf-memory').checked = false;
    setText(el('tf-error'), '');
    updateForm({ resetChoices: true });
    el('task-form-title').focus();
  }

  function closeForm({ focus = true } = {}) {
    ui.formOpen = false;
    el('task-form').hidden = true;
    el('tasks-main').hidden = false;
    if (focus) el('tasks-new').focus();
  }

  /** Provider, profile, access and dependency choices with the project's policy. */
  function updateForm({ resetChoices = false } = {}) {
    const project = formProject();
    const card = ctx.projectCard(project);
    const P = V.policy;
    const providerAllowed = p => !card || card.providers[p] !== false;
    fillSelect(doc, el('tf-provider'), [['', V.create.providerDefault], ...EXECUTION_PROVIDERS.map(p => [p, providerAllowed(p) ? V.provider[p] : t('tasks.view.create.notAllowed', { label: V.provider[p] })])], '');
    for (const option of el('tf-provider').options) option.disabled = option.value !== '' && !providerAllowed(option.value);
    if (resetChoices || el('tf-provider').selectedOptions[0]?.disabled) el('tf-provider').value = '';
    const writeAllowed = !card || card.writeTasks;
    fillSelect(doc, el('tf-access'), ACCESS_LEVELS.map(a => [a, a === 'write' && !writeAllowed ? t('tasks.view.create.notAllowed', { label: V.access.write }) : V.access[a]]), 'read-only');
    for (const option of el('tf-access').options) option.disabled = option.value === 'write' && !writeAllowed;
    if (resetChoices || el('tf-access').selectedOptions[0]?.disabled) el('tf-access').value = 'read-only';
    const profiles = ctx.profiles().filter(p => p.projects === null || p.projects.includes(project));
    fillSelect(doc, el('tf-profile'), [['', V.create.profileDefault], ...profiles.map(p => [p.id, t('tasks.view.create.profileOption', { label: p.label, provider: V.provider[p.provider] })])], '');
    if (resetChoices) el('tf-profile').value = '';

    // Dependencies and context come from the listed tasks of the same project.
    const same = project === ctx.project();
    const tasks = same ? (tasksData()?.tasks ?? []).filter(x => x.state !== 'rejected') : [];
    const checks = (id, name, list) => {
      const chosen = resetChoices ? new Set() : new Set([...el(id).querySelectorAll('input:checked')].map(i => i.value));
      fill(el(id), list.length
        ? list.slice(0, 40).map(x => h(doc, 'label', { class: 'check' },
          h(doc, 'input', { type: 'checkbox', name, value: x.handle, checked: chosen.has(x.handle) }),
          h(doc, 'span', { text: t('tasks.view.create.taskOption', { title: x.title, handle: x.handle, state: taskStateLabel(x.state) }) })))
        : h(doc, 'p', { class: 'sub', text: same ? V.create.noTasks : V.create.otherProject }));
      limitChecks(id);
    };
    checks('tf-depends', 'dependsOn', tasks);
    checks('tf-context', 'contextFrom', tasks.filter(x => x.state === 'completed'));

    const notes = [];
    if (!card) notes.push(h(doc, 'p', { class: 'note', text: P.unknown }));
    else {
      if (!card.readOnlyTasks) notes.push(h(doc, 'p', { class: 'note warn', dataset: { policy: 'tasks-disabled' }, text: P.tasksDisabled }));
      if (!card.writeTasks) notes.push(h(doc, 'p', { class: 'note', dataset: { policy: 'write-disabled' }, text: P.writeDisabled }));
      for (const p of EXECUTION_PROVIDERS) if (!card.providers[p]) notes.push(h(doc, 'p', { class: 'note', dataset: { policy: `provider-${p}` }, text: t('tasks.view.policy.providerDisabled', { provider: V.provider[p] }) }));
      if (!card.readOnlyTasks || !card.writeTasks || EXECUTION_PROVIDERS.some(p => !card.providers[p])) notes.push(adminHint());
    }
    if (el('tf-access').value === 'write') notes.push(h(doc, 'p', { class: 'note warn', text: V.create.writeNote }));
    fill(el('tf-policy'), notes);
    el('tf-submit').disabled = Boolean(card && !card.readOnlyTasks);
  }

  function limitChecks(id) {
    const boxes = [...el(id).querySelectorAll('input[type=checkbox]')];
    const full = boxes.filter(b => b.checked).length >= LIMITS.dependsOnMax;
    for (const b of boxes) b.disabled = full && !b.checked;
  }

  function readForm() {
    const value = id => el(id).value;
    const checked = id => [...el(id).querySelectorAll('input:checked')].map(i => i.value);
    const input = {
      project: formProject(),
      title: value('tf-title').trim(),
      instructions: value('tf-instructions').trim(),
      kind: value('tf-kind'),
      access: value('tf-access'),
      priority: value('tf-priority'),
      dependsOn: checked('tf-depends'),
      contextFrom: checked('tf-context'),
      includeMemory: el('tf-memory').checked
    };
    if (value('tf-provider')) input.provider = value('tf-provider');
    if (value('tf-profile')) input.profile = value('tf-profile');
    return input;
  }

  async function submitForm(event) {
    event.preventDefault();
    if (ui.acting) return;
    const input = readForm();
    const E = V.create.errors;
    if (!input.title) return formError(E.title, 'tf-title');
    if (!input.instructions) return formError(E.instructions, 'tf-instructions');
    if (!TaskCreateInput.safeParse(input).success) return formError(E.invalid, 'tf-title');
    setText(el('tf-error'), '');
    const F = V.fields;
    const ok = await ctx.confirm({
      title: V.create.confirmTitle,
      body: [
        fields(doc, [
          [F.project, ctx.projectLabel(input.project)],
          [F.task, input.title],
          [F.kind, V.kind[input.kind]],
          [F.provider, input.provider ? V.provider[input.provider] : V.create.providerDefault],
          [F.profile, input.profile ?? V.defaultProfile],
          [F.access, V.access[input.access]],
          [F.priority, V.priority[input.priority]]
        ]),
        h(doc, 'p', { text: input.access === 'write' ? V.create.writeNote : V.create.confirmBody })
      ],
      confirmLabel: V.create.submit
    });
    if (!ok || ctx.disposed()) return;
    ui.acting = true;
    el('tf-submit').disabled = true;
    try {
      const data = await ctx.read(TASK_CREATE_TOOL, input, parseTaskOutput, undefined, input.project);
      if (ctx.disposed()) return;
      ctx.message(t('tasks.view.create.created', { handle: data.task.handle, project: ctx.projectLabel(input.project) }), 'ok');
      closeForm({ focus: input.project !== ctx.project() });
      if (input.project === ctx.project()) {
        ui.selected = data.task.handle;
        detail.put(`${input.project}:${data.task.handle}`, data);
        ctx.reload.tasks();
        el('task-detail-title').focus();
      }
    } catch (e) {
      if (ctx.disposed()) return;
      formError(ctx.describeError(e));
    } finally {
      if (!ctx.disposed()) {
        ui.acting = false;
        el('tf-submit').disabled = false;
        if (ui.formOpen) updateForm();
      }
    }
  }

  function formError(text, focusId = null) {
    setText(el('tf-error'), text);
    if (focusId) el(focusId).focus();
  }

  // ---- Activity: task lifecycle events ------------------------------------------

  /** Lifecycle events derived from the listed tasks' own timestamps (nothing is simulated). */
  function taskEvents(data) {
    const out = [];
    for (const task of data.tasks) {
      out.push({ at: task.createdAt, kind: 'created', task });
      if (task.startedAt) out.push({ at: task.startedAt, kind: 'started', task });
      if (task.finishedAt) out.push({ at: task.finishedAt, kind: 'finished', task });
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  function renderEvents() {
    const container = el('activity-tasks');
    const section = el('activity-tasks-section');
    const state = tasksState();
    const available = ctx.connected() && ctx.capsStatus() === 'ok' && ctx.has(TASKS_TOOL);
    section.hidden = !available;
    eventsMemo(signature([available, state.status, state.error, state.data?.tasks, ui.events.visible]), () => {
      el('activity-tasks-more').hidden = true;
      if (!available) { fill(container); return; }
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const events = taskEvents(state.data);
      if (!events.length) { fill(container, stateCard(doc, ['empty', V.events.empty, ''])); return; }
      fill(container, h(doc, 'ol', { class: 'timeline' }, events.slice(0, ui.events.visible).map(ev => h(doc, 'li', { class: 'event', dataset: { kind: `task-${ev.kind}`, state: ev.task.state } },
        h(doc, 'time', { datetime: ev.at, text: formatShort(ev.at) }),
        h(doc, 'span', { class: 'kind', text: ev.kind === 'finished' ? t('tasks.view.events.finished', { state: taskStateLabel(ev.task.state) }) : V.events[ev.kind] }),
        h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-task', handle: ev.task.handle }, text: ev.task.title }),
        h(doc, 'code', { class: 'type', text: ev.task.handle })))));
      el('activity-tasks-more').hidden = events.length <= ui.events.visible;
    });
  }

  // ---- Wiring ----------------------------------------------------------------------

  function render() {
    renderList();
    renderDetail();
    renderEvents();
  }

  /** The list changed (cycle, poll or action): an open detail follows when its task changed. */
  function onTasks() {
    render();
    const data = tasksData();
    if (!data || !ui.selected || detail.busy) return;
    const summary = data.tasks.find(x => x.handle === ui.selected);
    const shown = detail.state.data?.task;
    if (summary && shown && summary.updatedAt !== shown.updatedAt) loadDetail(ctx.project(), ui.selected);
  }

  wireListbox(on, el('tasks-list'), (handle, opts) => open(handle, opts));
  on(el('tasks-list'), 'click', event => {
    const action = event.target.closest?.('[data-action]')?.dataset.action;
    if (action === 'new-task') openForm();
    if (action === 'clear-task-filters') { ui.filter = { state: 'all', priority: 'all' }; el('tasks-state').value = 'all'; el('tasks-priority').value = 'all'; ui.page.reset(); renderList(); el('tasks-state').focus(); }
  });
  for (const [id, keyName] of [['tasks-state', 'state'], ['tasks-priority', 'priority']]) {
    on(el(id), 'change', () => { ui.filter = { ...ui.filter, [keyName]: el(id).value }; ui.page.reset(); renderList(); });
  }
  on(el('tasks-more'), 'click', () => { ui.page.more(); renderList(); });
  on(el('tasks-new'), 'click', openForm);
  on(el('task-detail-close'), 'click', closeDetail);
  on(el('task-detail'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeDetail(); } });
  on(el('task-detail'), 'click', event => {
    const target = event.target.closest?.('[data-action]');
    if (!target) return;
    if (target.dataset.action === 'open-task') open(target.dataset.handle, { focus: true });
    else act(target.dataset.action);
  });
  on(el('task-form'), 'submit', submitForm);
  on(el('tf-cancel'), 'click', closeForm);
  on(el('task-form'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeForm(); } });
  for (const id of ['tf-project', 'tf-access']) on(el(id), 'change', () => updateForm({ resetChoices: id === 'tf-project' }));
  for (const id of ['tf-depends', 'tf-context']) on(el(id), 'change', () => limitChecks(id));
  on(el('activity-tasks'), 'click', event => {
    const target = event.target.closest?.('[data-action=open-task]');
    if (!target) return;
    ctx.selectTab('tasks');
    open(target.dataset.handle, { focus: true });
  });
  on(el('activity-tasks-more'), 'click', () => { ui.events.more(); renderEvents(); });

  return {
    fillStaticText,
    render,
    onTasks,
    activate() { if (tasksState().status === 'idle') ctx.reload.tasks(); },
    open,
    openForm,
    /** Shows only the tasks in `state` (Overview quick actions). */
    filter(state) {
      ui.filter = { state, priority: 'all' };
      el('tasks-state').value = state;
      el('tasks-priority').value = 'all';
      ui.page.reset();
      renderList();
    },
    get selected() { return ui.selected; },
    /** Detail polling: the open detail of an active task is re-read with the list. */
    refreshDetail() {
      if (!ui.selected || detail.busy || detail.state.status !== 'ok') return null;
      if (!isActiveTask(detail.state.data.task)) return null;
      return loadDetail(ctx.project(), ui.selected);
    },
    reset() {
      ui.selected = null;
      ui.page.reset();
      ui.events.reset();
      detail.reset();
      if (ui.formOpen) closeForm({ focus: false });
      render();
    },
    dispose() { detail.abort(); }
  };
}

/** Analyzed revision of a task: short commit and branch, with its meaning as a tooltip. */
export function revisionLabel(doc, rev) {
  if (!rev) return h(doc, 'span', { class: 'chip revision', dataset: { revision: 'none' }, title: V.revision.note, text: V.revision.unknown });
  const commit = rev.commit.slice(0, 12);
  const text = rev.branch ? t('tasks.view.revision.value', { commit, branch: rev.branch }) : t('tasks.view.revision.detached', { commit });
  return h(doc, 'span', { class: 'chip revision', dataset: { revision: rev.commit }, title: `${rev.commit}\n${V.revision.note}` }, h(doc, 'code', { text }));
}

/** Result block shared by the task detail and the Reports panel. */
export function resultBlock(doc, result) {
  return [
    h(doc, 'p', {}, chip(doc, labelOf(V.resultStatus, result.status), { result: result.status })),
    h(doc, 'div', { class: 'md' }, renderMarkdown(doc, result.summary)),
    result.truncated ? h(doc, 'p', { class: 'note', text: V.resultTruncated }) : null,
    result.findings.length
      ? h(doc, 'ul', { class: 'findings', dataset: { list: 'findings' } }, result.findings.map(f => h(doc, 'li', { class: 'finding card', dataset: { severity: f.severity } },
        h(doc, 'div', { class: 'row-main' }, chip(doc, labelOf(V.severity, f.severity), { severity: f.severity }), h(doc, 'strong', { text: f.title })),
        f.detail ? h(doc, 'p', { class: 'detail-text', text: f.detail }) : null,
        f.evidence.length ? h(doc, 'div', { class: 'chips' }, f.evidence.map(ev => evidenceChip(doc, ev))) : null)))
      : h(doc, 'p', { class: 'sub', text: V.noFindings })
  ];
}

/** Evidence location chip; unverified evidence (file not found in the project) is marked. */
export function evidenceChip(doc, ev) {
  const text = ev.lines ? t('tasks.view.evidence.location', { file: ev.file, lines: ev.lines }) : ev.file;
  return h(doc, 'span', { class: `chip evidence ${ev.verified ? 'ok' : 'warn'}`, dataset: { verified: String(ev.verified) } },
    h(doc, 'code', { text }),
    h(doc, 'span', { class: 'mark', text: ev.verified ? V.evidence.verified : V.evidence.unverified }));
}
