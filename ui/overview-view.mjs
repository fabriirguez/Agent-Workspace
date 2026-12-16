// Overview command-center summary (v1.0): real counts from the agents, tasks
// and memory reads of the selected project, the provider availability summary
// and quick actions for features the server actually provides. A value that
// cannot be read is shown as unavailable, never as zero.
import { strings, t } from '../i18n/en.mjs';
import { INTEGRATIONS_TOOL } from '../shared/integrations-contract.mjs';
import { SETTINGS_UPDATE_TOOL } from '../shared/settings-contract.mjs';
import { MEMORY_TOOL } from '../shared/memory-contract.mjs';
import { TASK_CREATE_TOOL, TASK_STATES, TASKS_TOOL } from '../shared/tasks-contract.mjs';
import { KNOWLEDGE_TOOL } from '../shared/knowledge-contract.mjs';
import { chip, fill, formatShort, h, memo, signature } from './dom.mjs';
import { blocker, labelOf, resourceBlocker, stateCard } from './kit.mjs';
import { taskStateLabel } from './tasks-view.mjs';

const O = strings.shell.overview;
const RECENT_TASKS = 5;

export function createOverviewPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const summaryMemo = memo();
  const tasksMemo = memo();
  const providersMemo = memo();

  function fillStaticText() {
    const map = { 'ov-summary-heading': O.summaryHeading, 'ov-tasks-heading': O.tasksHeading, 'ov-providers-heading': O.providersHeading };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    render();
  }

  const okData = res => (res.state.status === 'ok' ? res.state.data : null);

  /** One metric: a number when known, the unavailable mark otherwise. */
  const metric = (key, value, label, note = null) => h(doc, 'div', { class: 'card', dataset: { metric: key, known: String(value !== null) } },
    h(doc, 'span', { class: 'metric', text: value === null ? strings.metrics.empty : String(value) }),
    h(doc, 'span', { class: 'label', text: label }),
    note ? h(doc, 'span', { class: 'hint', text: note }) : null);

  function renderSummary() {
    const agents = ctx.agentsState();
    const tasks = ctx.has(TASKS_TOOL) ? okData(ctx.resources.tasks) : null;
    const memory = ctx.has(MEMORY_TOOL) ? okData(ctx.resources.memory) : null;
    const key = signature([agents.status === 'ok' ? agents.data.counts.running : null, tasks?.counts, memory?.pending.length, ctx.capsStatus(), ctx.connected(),
      ctx.has(TASKS_TOOL), ctx.has(MEMORY_TOOL), ctx.has(TASK_CREATE_TOOL), ctx.has(KNOWLEDGE_TOOL), ctx.has(INTEGRATIONS_TOOL)]);
    summaryMemo(key, () => {
      const unavailable = has => (has ? null : O.unavailable);
      const counts = tasks?.counts ?? null;
      const n = s => (counts ? counts[s] ?? 0 : null);
      fill(el('ov-summary'),
        metric('agents-running', agents.status === 'ok' ? agents.data.counts.running : null, O.metrics.agentsRunning),
        metric('tasks-running', n('running'), O.metrics.tasksRunning, unavailable(ctx.has(TASKS_TOOL))),
        metric('tasks-waiting', counts ? n('queued') + n('blocked') : null, O.metrics.tasksWaiting, unavailable(ctx.has(TASKS_TOOL))),
        metric('approvals', n('awaiting-approval'), O.metrics.approvals, unavailable(ctx.has(TASKS_TOOL))),
        metric('proposals', memory ? memory.pending.length : null, O.metrics.proposals, unavailable(ctx.has(MEMORY_TOOL))));
      const approvals = n('awaiting-approval') ?? 0;
      const proposals = memory?.pending.length ?? 0;
      const actions = [];
      if (ctx.has(TASK_CREATE_TOOL)) actions.push(['new-task', O.actions.newTask, 'primary']);
      if (approvals > 0) actions.push(['review-approvals', t('shell.overview.actions.reviewApprovals', { count: approvals }), '']);
      if (proposals > 0) actions.push(['review-proposals', t('shell.overview.actions.reviewProposals', { count: proposals }), '']);
      if (ctx.has(TASKS_TOOL)) actions.push(['open-tasks', O.actions.openTasks, '']);
      if (ctx.has(KNOWLEDGE_TOOL)) actions.push(['open-knowledge', O.actions.openKnowledge, '']);
      if (ctx.has(INTEGRATIONS_TOOL)) actions.push(['open-integrations', O.actions.openIntegrations, '']);
      fill(el('ov-actions'), actions.map(([action, text, cls]) => h(doc, 'button', { type: 'button', class: cls || null, dataset: { action }, text })));
      el('ov-actions').hidden = actions.length === 0;
    });
  }

  function renderTasks() {
    const container = el('ov-tasks');
    const blocked = blocker(ctx, [TASKS_TOOL], strings.shell.features.tasks);
    const state = ctx.resources.tasks.state;
    tasksMemo(signature([blocked, state.status, state.error, state.data]), () => {
      const empty = blocked ?? resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const data = state.data;
      const total = data.tasks.length;
      const recent = data.tasks.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, RECENT_TASKS);
      fill(container,
        h(doc, 'div', { class: 'chips', dataset: { list: 'task-counts' } }, TASK_STATES.filter(s => (data.counts[s] ?? 0) > 0)
          .map(s => chip(doc, t('shell.overview.stateCount', { state: taskStateLabel(s), count: data.counts[s] }), { state: s }))),
        h(doc, 'p', { class: 'sub', text: t('tasks.view.scheduler', { running: data.scheduler.running, queued: data.scheduler.queued, slots: data.scheduler.slots }) }),
        data.scheduler.executionAvailable ? null : h(doc, 'p', { class: 'note warn', text: strings.tasks.view.noExecution }),
        total
          ? h(doc, 'ul', { class: 'plain' }, recent.map(task => h(doc, 'li', {}, h(doc, 'button', { type: 'button', class: 'link', dataset: { action: 'open-task', handle: task.handle } },
            h(doc, 'strong', { text: task.title }), h(doc, 'code', { class: 'type', text: task.handle }),
            chip(doc, taskStateLabel(task.state), { state: task.state }),
            h(doc, 'span', { class: 'sub', text: formatShort(task.updatedAt) })))))
          : h(doc, 'p', { text: strings.tasks.view.empty.body }));
    });
  }

  function renderProviders() {
    const container = el('ov-providers');
    const blocked = blocker(ctx, [INTEGRATIONS_TOOL], strings.shell.features.integrations);
    const state = ctx.resources.integrations.state;
    providersMemo(signature([blocked, state.status, state.error, state.data?.providers.map(p => [p.id, p.label, p.state])]), () => {
      const empty = blocked ?? resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const I = strings.integrations.view;
      fill(container, state.data.providers.length
        ? h(doc, 'ul', { class: 'plain providers' }, state.data.providers.map(p => h(doc, 'li', { class: 'provider-row', dataset: { provider: p.id, state: p.state } },
          h(doc, 'strong', { text: p.label }), chip(doc, labelOf(I.state, p.state), { pstate: p.state }))))
        : h(doc, 'p', { text: I.empty }));
    });
  }

  /** First run: no project is registered, so the overview says how to add one. */
  function renderOnboarding() {
    const box = el('ov-onboarding');
    const empty = ctx.projectsKnown() && ctx.projects().length === 0;
    box.hidden = !empty;
    if (!empty) { fill(box); return; }
    const B = O.onboarding;
    fill(box,
      h(doc, 'h2', { id: 'ov-onboarding-heading', text: B.title }),
      h(doc, 'p', { text: B.body }),
      ctx.has(SETTINGS_UPDATE_TOOL) ? h(doc, 'div', { class: 'actions' }, h(doc, 'button', { type: 'button', class: 'primary', dataset: { action: 'add-project' }, text: B.add })) : null,
      h(doc, 'p', { class: 'sub', text: B.cli }),
      h(doc, 'code', { text: B.command }));
  }

  function render() {
    renderOnboarding();
    renderSummary();
    renderTasks();
    renderProviders();
  }

  on(el('view-overview'), 'click', event => {
    const target = event.target.closest?.('[data-action]');
    if (!target || !el('view-overview').contains(target)) return;
    switch (target.dataset.action) {
      case 'new-task': ctx.selectTab('tasks'); ctx.panels.tasks.openForm(); break;
      case 'review-approvals': ctx.selectTab('tasks'); ctx.panels.tasks.filter('awaiting-approval'); break;
      case 'review-proposals': ctx.selectTab('memory', { focusId: 'mem-pending-heading' }); break;
      case 'open-tasks': ctx.selectTab('tasks'); break;
      case 'open-knowledge': ctx.selectTab('knowledge'); break;
      case 'open-integrations': ctx.selectTab('integrations'); break;
      case 'add-project': ctx.selectTab('settings', { focusId: 'set-project-add' }); break;
      case 'open-task': ctx.selectTab('tasks'); ctx.panels.tasks.open(target.dataset.handle, { focus: true }); break;
      default:
    }
  });

  return {
    fillStaticText,
    render,
    activate() {
      if (ctx.has(INTEGRATIONS_TOOL)) ctx.reload.integrations({ ifIdle: true });
      if (ctx.resources.tasks.state.status === 'idle') ctx.reload.tasks();
      if (ctx.resources.memory.state.status === 'idle') ctx.reload.memory();
    }
  };
}
