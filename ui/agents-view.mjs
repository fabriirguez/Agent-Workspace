// Overview, Agents and Activity panels of the Agent Explorer (v0.2.0).
//
// This module only renders data that already passed the strict contract
// (shared/agents-contract.mjs) and text from the dictionary. It never parses
// tool results and never starts requests: opening an agent's details goes
// through the controller (ui/view.mjs), which owns correlation and validation.
//
// Tree (WAI-ARIA tree pattern): sessions are roots; inside a session the
// "Main thread" group holds verified children of the main thread, verified
// agent children nest under their parent, and membership-only or unknown
// parents form a separate "Parent not verified" group whose entries are never
// drawn as anyone's child (see ui/agents-model.mjs). Keyboard: Up/Down,
// Home/End, Right/Left to expand, collapse or move between levels, and
// Enter/Space to open an agent or toggle a group.
import { strings, t } from '../i18n/en.mjs';
import { ACTIVITY_KINDS, AGENT_STATES, PROVENANCE } from '../shared/agents-contract.mjs';
import { TASK_HANDLE } from '../shared/common-contract.mjs';
import { emptyCard, fill, fillSelect, formatDateTime, formatShort, h, setText } from './dom.mjs';
import { EMPTY_FILTERS, activityMatcher, buildSessions, countNodes, indexHandles, newestFirst, oldestFirst, runningAgents } from './agents-model.mjs';

export const ACTIVITY_PAGE = 100;
export const OVERVIEW_ACTIVITY = 8;
export const OVERVIEW_RUNNING = 10;
const COUNT_KEYS = ['sessions', 'agents', 'running', 'verifiedEdges', 'membershipOnly', 'unknownParents', 'inferredStates'];

const S = strings.agents;
const label = (table, key, fallback) => (Object.hasOwn(table, key) ? table[key] : fallback);
const modeKey = background => (background === true ? 'background' : background === false ? 'foreground' : 'unknown');
const agentState = s => t('agents.stateWithProvenance', { state: label(S.state, s.value, s.value), provenance: label(S.stateProvenance, s.provenance, S.stateProvenance.unknown) });
const sessionState = s => t('agents.stateWithProvenance', { state: label(S.sessionState, s.value, S.sessionState.unknown), provenance: label(S.stateProvenance, s.provenance, S.stateProvenance.unknown) });

export function createAgentsPanel({ doc, on, onOpenDetail, onCloseDetail, onSelectTab, onOpenTask = () => {} }) {
  const el = id => doc.getElementById(id);
  const ui = {
    agents: { status: 'idle', data: null, error: null },
    index: indexHandles(null),
    filters: { ...EMPTY_FILTERS },
    collapsed: new Set(),
    focusKey: null,
    selected: null,
    activity: { kind: 'all', scope: 'all', visible: ACTIVITY_PAGE },
    ids: 0,
    signature: null,
    detailSignature: null
  };

  const chip = (text, dataset = {}, extraClass = '') => h(doc, 'span', { class: `chip ${extraClass}`.trim(), dataset, text });
  const stateChip = state => chip(agentState(state), { state: state.value, provenance: state.provenance });
  const agentLabel = handle => ui.index.agents.get(handle)?.agent.label ?? handle;
  const sessionLabel = handle => ui.index.sessions.get(handle)?.label ?? handle;

  // ---- Static text ------------------------------------------------------

  function fillStaticText() {
    const map = {
      'ov-counts-heading': strings.overview.countsHeading, 'ov-engine-heading': strings.overview.engineHeading,
      'ov-running-heading': strings.overview.runningHeading, 'ov-activity-heading': strings.overview.activityHeading,
      'ov-workspace-heading': strings.overview.workspaceHeading,
      'agent-search-label': S.search, 'filter-state-label': S.filterState, 'filter-provenance-label': S.filterProvenance,
      'filter-background-label': S.filterBackground, 'legend-summary': S.legendSummary, 'detail-close': strings.detail.close,
      'activity-kind-label': strings.activity.filterKind, 'activity-scope-label': strings.activity.filterScope,
      'activity-legend-summary': strings.activity.legendSummary
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('agent-search').setAttribute('placeholder', S.searchPlaceholder);
    fillSelect(doc, el('filter-state'), [['all', S.allStates], ...AGENT_STATES.map(v => [v, S.state[v]])]);
    fillSelect(doc, el('filter-provenance'), [['all', S.allProvenance], ...PROVENANCE.map(v => [v, S.provenance[v]]), ['conflict', S.conflictOption]]);
    fillSelect(doc, el('filter-background'), [['all', S.allModes], ...['background', 'foreground', 'unknown'].map(v => [v, S.mode[v]])]);
    fillSelect(doc, el('activity-kind'), [['all', strings.activity.allKinds], ...ACTIVITY_KINDS.map(k => [k, strings.activity.kinds[k]])]);
    fillSelect(doc, el('activity-scope'), [['all', strings.activity.allScopes]]);
    const L = S.legend;
    fill(el('legend'), [
      [chip(S.provenance['verified-immediate-parent'], { edge: 'verified-immediate-parent' }), L.verified],
      [chip(S.provenance['session-membership'], { edge: 'session-membership' }), L.membership],
      [chip(S.provenance['unknown-parent'], { edge: 'unknown-parent' }), L.unknown],
      [chip(S.conflict, { conflict: 'true' }, 'warn'), L.conflict],
      [chip(S.stateProvenance.inferred, { provenance: 'inferred' }), L.inferred],
      [chip(S.state.stopped, { state: 'stopped' }), L.stopped]
    ].map(([c, text]) => h(doc, 'li', {}, c, h(doc, 'span', { text }))));
    const A = strings.activity.legend;
    fill(el('activity-legend'), [
      [null, A.order],
      [chip(strings.activity.provenance.observed, { provenance: 'observed' }), A.observed],
      [chip(strings.activity.provenance.inferred, { provenance: 'inferred' }), A.inferred],
      [null, A.launches],
      [chip(strings.activity.background, { mode: 'background' }), A.background],
      [null, A.agents],
      [null, A.turns],
      [null, A.tasks]
    ].map(([c, text]) => h(doc, 'li', {}, c, h(doc, 'span', { text }))));
    renderAll();
  }

  // ---- Empty states -------------------------------------------------------

  /** [reason, title, body] when the agent panels cannot show data, else null. */
  function emptyState() {
    const { status, data, error } = ui.agents;
    const E = S.empty;
    if (status === 'disconnected') return ['disconnected', E.disconnectedTitle, E.disconnectedBody];
    if (status === 'error') return ['error', E.errorTitle, error];
    if (status === 'loading') return ['loading', E.loadingTitle, E.loadingBody];
    if (status !== 'ok') return ['idle', E.notLoadedTitle, E.notLoadedBody];
    if (data.engine.state === 'unavailable') return ['unavailable', E.unavailableTitle, E.unavailableBody];
    if (data.engine.state === 'no-data') return ['no-data', E.noDataTitle, E.noDataBody];
    return null;
  }

  const emptyBox = ([reason, title, body], ...extra) => {
    const box = emptyCard(doc, title, body, ...extra);
    box.dataset.empty = reason;
    return box;
  };

  // ---- Overview -----------------------------------------------------------

  function renderOverview(changed = true) {
    const { status, data } = ui.agents;
    const ok = status === 'ok';
    renderEngine();
    if (!changed) return;
    fill(el('ov-counts'), COUNT_KEYS.map(k => h(doc, 'div', { class: 'card', dataset: { count: k } },
      h(doc, 'span', { class: 'metric', text: ok ? String(data.counts[k]) : strings.metrics.empty }),
      h(doc, 'span', { class: 'label', text: strings.overview.counts[k] }))));

    const running = el('ov-running');
    const recent = el('ov-activity');
    if (!ok || emptyState()) {
      fill(running, h(doc, 'p', { text: strings.overview.notLoaded }));
      fill(recent, h(doc, 'p', { text: strings.overview.notLoaded }));
      return;
    }
    const list = runningAgents(data);
    if (!list.length) fill(running, h(doc, 'p', { text: strings.overview.runningEmpty }));
    else {
      fill(running, [
        h(doc, 'ul', { class: 'plain' }, list.slice(0, OVERVIEW_RUNNING).map(({ agent: a, session: s }) => h(doc, 'li', {},
          h(doc, 'button', { type: 'button', class: 'link', dataset: { action: 'open-agent', handle: a.handle } },
            h(doc, 'strong', { text: a.label }),
            a.type ? h(doc, 'code', { class: 'type', text: a.type }) : null,
            h(doc, 'span', { class: 'sub', text: s.label }),
            stateChip(a.state))))),
        list.length > OVERVIEW_RUNNING ? h(doc, 'p', { text: t('overview.runningMore', { count: list.length - OVERVIEW_RUNNING }) }) : null
      ]);
    }
    const latest = newestFirst(data.activity).slice(0, OVERVIEW_ACTIVITY);
    fill(recent, latest.length ? h(doc, 'ol', { class: 'timeline' }, latest.map(eventItem)) : h(doc, 'p', { text: strings.overview.activityEmpty }));
  }

  /** Engine card: rendered on every update, because it carries the observation time. */
  function renderEngine() {
    const { status, data } = ui.agents;
    const engine = el('ov-engine');
    if (status !== 'ok') {
      const [reason, title, body] = emptyState();
      engine.dataset.engine = reason;
      fill(engine, h(doc, 'strong', { text: title }), h(doc, 'p', { text: body }));
    } else {
      const O = strings.overview;
      engine.dataset.engine = data.engine.state;
      const truncated = data.engine.truncated || data.sessionsTruncated || data.activityTruncated;
      fill(engine,
        h(doc, 'strong', { text: O.engineState[data.engine.state] }),
        data.engine.state === 'no-data' ? h(doc, 'p', { text: S.empty.noDataBody }) : null,
        data.engine.state === 'unavailable' ? h(doc, 'p', { text: S.empty.unavailableBody }) : null,
        h(doc, 'p', { text: t('overview.window', { hours: data.windowHours }) }),
        h(doc, 'p', { text: t('overview.observedAt', { time: formatDateTime(data.observedAt) }) }),
        h(doc, 'p', { text: O.liveness[data.engine.liveness] }),
        data.engine.malformedRecords > 0 ? h(doc, 'p', { text: t('overview.malformed', { count: data.engine.malformedRecords }) }) : null,
        truncated ? h(doc, 'p', { class: 'note', text: O.truncated }) : null
      );
    }
  }

  // ---- Activity items -------------------------------------------------------

  function eventItem(item) {
    return h(doc, 'li', { class: 'event', dataset: { kind: item.kind, provenance: item.provenance } },
      h(doc, 'time', { datetime: item.at, text: formatShort(item.at) }),
      h(doc, 'span', { class: 'kind', text: label(strings.activity.kinds, item.kind, item.kind) }),
      h(doc, 'span', { class: 'who' },
        h(doc, 'span', { text: sessionLabel(item.session) }),
        item.agent ? h(doc, 'span', { text: agentLabel(item.agent) }) : null),
      item.child ? h(doc, 'span', { class: 'sub', text: t('activity.related', { label: agentLabel(item.child) }) }) : null,
      chip(label(strings.activity.provenance, item.provenance, item.provenance), { provenance: item.provenance }),
      item.background === true ? chip(strings.activity.background, { mode: 'background' }) : null,
      item.status ? h(doc, 'code', { class: 'type', text: item.status }) : null);
  }

  // ---- Agents tree ------------------------------------------------------

  function treeItem({ key, kind, level, pos, size, row, children, groupClass = null, dataset = {}, selected = false }) {
    const id = `aw-row-${++ui.ids}`;
    const li = h(doc, 'li', {
      role: 'treeitem', 'aria-level': level, 'aria-setsize': size, 'aria-posinset': pos, 'aria-labelledby': id,
      'aria-selected': selected ? 'true' : null, tabindex: '-1', dataset: { key, kind, ...dataset }
    }, h(doc, 'div', { class: 'row', id }, h(doc, 'span', { class: 'twisty', 'aria-hidden': 'true' }), row));
    if (children.length) {
      const expanded = !ui.collapsed.has(key);
      li.setAttribute('aria-expanded', String(expanded));
      li.append(h(doc, 'ul', { role: 'group', class: groupClass, hidden: !expanded }, children));
    }
    return li;
  }

  function agentItem(session, node, level, pos, size) {
    const a = node.agent;
    const p = a.parent;
    const row = [
      h(doc, 'strong', { class: 'name', text: a.label }),
      a.type ? h(doc, 'code', { class: 'type', text: a.type }) : h(doc, 'span', { class: 'sub', text: S.untyped }),
      h(doc, 'span', { class: 'sub', text: label(S.category, a.category, S.category.unknown) }),
      h(doc, 'span', { class: 'chips' },
        stateChip(a.state),
        chip(S.provenance[p.provenance], { edge: p.provenance }),
        p.conflict ? chip(S.conflict, { conflict: 'true' }, 'warn') : null,
        a.background !== false ? chip(S.mode[modeKey(a.background)], { mode: modeKey(a.background) }) : null,
        a.resumptions > 0 ? chip(t('agents.resumptions', { count: a.resumptions }), { counter: 'resumptions' }) : null,
        a.resumeRequests > 0 ? chip(t('agents.resumeRequests', { count: a.resumeRequests }), { counter: 'resume-requests' }) : null,
        a.ambiguousStarts > 0 ? chip(t('agents.ambiguousStarts', { count: a.ambiguousStarts }), { counter: 'ambiguous-starts' }, 'warn') : null,
        a.launchFailed ? chip(S.launchFailed, { counter: 'launch-failed' }, 'bad') : null),
      node.context ? h(doc, 'span', { class: 'sr-only', text: S.context }) : null
    ];
    const children = node.children.map((c, i) => agentItem(session, c, level + 1, i + 1, node.children.length));
    return treeItem({
      key: `${session.handle}:${a.handle}`, kind: 'agent', level, pos, size, row, children, groupClass: 'children', selected: ui.selected === a.handle,
      dataset: { handle: a.handle, provenance: p.provenance, conflict: String(p.conflict), state: a.state.value, stateProvenance: a.state.provenance, context: node.context ? 'true' : null }
    });
  }

  function sessionItem({ session: s, groups }, pos, size) {
    const defs = [
      ['main', groups.main, S.mainThread, S.mainThreadHint],
      ['unverified', groups.unverified, S.unverifiedGroup, S.unverifiedHint],
      ['detached', groups.detached, S.detachedGroup, S.detachedHint]
    ].filter(([, nodes]) => nodes.length);
    const children = defs.map(([group, nodes, title, hint], i) => treeItem({
      key: `${s.handle}:${group}`, kind: 'group', level: 2, pos: i + 1, size: defs.length, groupClass: group, dataset: { group },
      row: [h(doc, 'span', { class: 'name', text: title }), chip(t('agents.groupCount', { count: countNodes(nodes) })), h(doc, 'span', { class: 'hint', text: hint })],
      children: nodes.map((n, j) => agentItem(s, n, 3, j + 1, nodes.length))
    }));
    const row = [
      h(doc, 'strong', { class: 'name', text: s.label }),
      s.kind !== 'unknown' && Object.hasOwn(strings.kind, s.kind) ? h(doc, 'span', { class: 'sub', text: strings.kind[s.kind] }) : null,
      h(doc, 'span', { class: 'chips' },
        chip(sessionState(s.state), { state: s.state.value, provenance: s.state.provenance }),
        s.origin === 'workspace' ? chip(strings.sessions.launchedByWorkspace, { origin: 'workspace' }) : null,
        s.resumes > 0 ? chip(t('agents.sessionResumes', { count: s.resumes })) : null,
        s.agents.length === 0 ? chip(S.noAgents) : null),
      typeof s.task === 'string' && TASK_HANDLE.test(s.task)
        ? h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-task', handle: s.task }, text: t('sessions.task', { handle: s.task }) }) : null,
      s.startedAt ? h(doc, 'span', { class: 'sub', text: t('agents.startedAt', { time: formatShort(s.startedAt) }) }) : null,
      s.agentsTruncated ? h(doc, 'span', { class: 'hint', text: t('agents.truncatedAgents', { count: s.agents.length }) }) : null
    ];
    return treeItem({ key: s.handle, kind: 'session', level: 1, pos, size, row, children, dataset: { handle: s.handle } });
  }

  const tree = () => el('agents-tree');
  const visibleItems = () => [...tree().querySelectorAll('[role=treeitem]')].filter(item => !item.parentElement.closest('ul[role=group][hidden]'));

  function setRoving(item) {
    for (const other of tree().querySelectorAll('[role=treeitem][tabindex="0"]')) if (other !== item) other.tabIndex = -1;
    item.tabIndex = 0;
    ui.focusKey = item.dataset.key;
  }

  function focusItem(item) {
    if (!item) return;
    setRoving(item);
    item.focus();
  }

  function setExpanded(item, expanded) {
    const group = [...item.children].find(c => c.getAttribute('role') === 'group');
    if (!group) return;
    item.setAttribute('aria-expanded', String(expanded));
    group.hidden = !expanded;
    if (expanded) ui.collapsed.delete(item.dataset.key); else ui.collapsed.add(item.dataset.key);
  }

  function markSelected() {
    for (const item of tree().querySelectorAll('[role=treeitem][data-kind=agent]')) {
      if (item.dataset.handle === ui.selected) item.setAttribute('aria-selected', 'true'); else item.removeAttribute('aria-selected');
    }
  }

  function openAgent(handle, focus) {
    ui.selected = handle;
    markSelected();
    onOpenDetail(handle, { focus, reveal: !focus });
  }

  function renderAgents() {
    const container = tree();
    const active = doc.activeElement;
    const hadFocus = Boolean(active && container.contains(active) && active.getAttribute('role') === 'treeitem');
    ui.ids = 0;
    const empty = emptyState();
    if (empty) {
      fill(container, emptyBox(empty));
      setText(el('agents-count'), '');
      return;
    }
    const { data } = ui.agents;
    const model = buildSessions(data, ui.filters);
    if (data.sessions.length === 0) {
      fill(container, emptyBox(['no-sessions', S.empty.noSessionsTitle, t('agents.empty.noSessionsBody', { hours: data.windowHours })]));
      setText(el('agents-count'), '');
      return;
    }
    if (model.sessions.length === 0) {
      fill(container, emptyBox(['filtered', S.empty.filteredTitle, S.empty.filteredBody],
        h(doc, 'button', { type: 'button', dataset: { action: 'clear-filters' }, text: S.empty.clearFilters })));
      setText(el('agents-count'), t('agents.shownCount', { shown: 0, total: model.total }));
      return;
    }
    const root = h(doc, 'ul', { role: 'tree', class: 'tree', 'aria-label': S.treeLabel },
      model.sessions.map((s, i) => sessionItem(s, i + 1, model.sessions.length)));
    fill(container, root, data.sessionsTruncated ? h(doc, 'p', { class: 'note', text: S.sessionsTruncated }) : null);
    setText(el('agents-count'), model.active ? t('agents.shownCount', { shown: model.shown, total: model.total }) : t('agents.totalCount', { total: model.total }));
    const items = visibleItems();
    const target = items.find(i => i.dataset.key === ui.focusKey) ?? items[0];
    if (target) { setRoving(target); if (hadFocus) target.focus(); }
  }

  function onTreeKey(event) {
    if (event.target.closest?.('button')) return; // a task link handles its own keys
    const item = event.target.closest?.('[role=treeitem]');
    if (!item || !tree().contains(item)) return;
    const items = visibleItems();
    const i = items.indexOf(item);
    const expanded = item.getAttribute('aria-expanded');
    switch (event.key) {
      case 'ArrowDown': focusItem(items[i + 1]); break;
      case 'ArrowUp': focusItem(items[i - 1]); break;
      case 'Home': focusItem(items[0]); break;
      case 'End': focusItem(items[items.length - 1]); break;
      case 'ArrowRight':
        if (expanded === 'false') setExpanded(item, true);
        else if (expanded === 'true') focusItem(item.querySelector('[role=group] > [role=treeitem]'));
        break;
      case 'ArrowLeft':
        if (expanded === 'true') setExpanded(item, false);
        else focusItem(item.parentElement.closest('[role=treeitem]'));
        break;
      case 'Enter':
      case ' ':
        if (item.dataset.kind === 'agent') openAgent(item.dataset.handle, true);
        else if (expanded !== null) setExpanded(item, expanded === 'false');
        break;
      default: return;
    }
    event.preventDefault();
  }

  function onTreeClick(event) {
    if (event.target.closest('[data-action=clear-filters]')) { clearFilters(); return; }
    const task = event.target.closest('[data-action=open-task]');
    if (task) { onOpenTask(task.dataset.handle); return; }
    const row = event.target.closest('.row');
    const item = row?.parentElement;
    if (!item || item.getAttribute('role') !== 'treeitem') return;
    setRoving(item);
    const expandable = item.hasAttribute('aria-expanded');
    if (expandable && (event.target.closest('.twisty') || item.dataset.kind !== 'agent')) setExpanded(item, item.getAttribute('aria-expanded') === 'false');
    else if (item.dataset.kind === 'agent') openAgent(item.dataset.handle, false);
  }

  function readFilters() {
    ui.filters = {
      query: el('agent-search').value,
      state: el('filter-state').value,
      provenance: el('filter-provenance').value,
      background: el('filter-background').value
    };
    ui.collapsed.clear(); // matches must be visible after a filter change
    renderAgents();
  }

  function clearFilters() {
    el('agent-search').value = '';
    for (const id of ['filter-state', 'filter-provenance', 'filter-background']) el(id).value = 'all';
    readFilters();
    el('agent-search').focus();
  }

  // ---- Detail panel -------------------------------------------------------

  function renderDetail(detail, { focus = false, reveal = false } = {}) {
    const aside = el('agent-detail');
    const body = el('detail-body');
    // An identical refresh of the open detail leaves the panel untouched.
    const signature = detail ? JSON.stringify([detail.handle, detail.status, detail.error, detail.data ? { ...detail.data, observedAt: '' } : null]) : null;
    if (signature !== null && signature === ui.detailSignature && !focus && !reveal && !aside.hidden) return;
    ui.detailSignature = signature;
    if (!detail) {
      aside.hidden = true;
      el('agents-layout').classList.remove('has-detail');
      fill(body);
      setText(el('detail-title'), '');
      ui.selected = null;
      markSelected();
      return;
    }
    ui.selected = detail.handle;
    markSelected();
    aside.hidden = false;
    aside.dataset.status = detail.status;
    aside.dataset.handle = detail.handle;
    el('agents-layout').classList.add('has-detail');
    const a = detail.status === 'ok' ? detail.data.agent : null;
    setText(el('detail-title'), a?.label ?? agentLabel(detail.handle));
    if (detail.status === 'loading') fill(body, h(doc, 'p', { text: strings.detail.loading }));
    else if (detail.status === 'error') fill(body, h(doc, 'p', { class: 'error', text: detail.error }));
    else if (!detail.data.found || !a) fill(body, h(doc, 'p', { dataset: { empty: 'not-found' }, text: strings.detail.notFound }));
    else fill(body, detailBody(detail.data, a));
    if (focus) el('detail-title').focus();
    else if (reveal && typeof aside.scrollIntoView === 'function') aside.scrollIntoView({ block: 'nearest' });
  }

  function detailBody(data, a) {
    const D = strings.detail;
    const F = D.fields;
    const time = iso => (iso ? formatDateTime(iso) : D.notRecorded);
    const parent = a.parent.kind === 'main-thread' ? D.parentMain : a.parent.kind === 'agent' && a.parent.handle ? agentLabel(a.parent.handle) : D.parentNone;
    const rows = [
      [F.handle, h(doc, 'code', { text: a.handle })],
      [F.session, data.session ? data.session.label : D.notRecorded],
      [F.type, a.type ? h(doc, 'code', { text: a.type }) : S.untyped],
      [F.category, label(S.category, a.category, S.category.unknown)],
      [F.mode, S.mode[modeKey(a.background)]],
      [F.state, stateChip(a.state)],
      [F.evidence, label(strings.evidence, a.state.evidence, a.state.evidence)],
      [F.parent, parent],
      [F.parentLink, h(doc, 'span', { class: 'chips' }, chip(S.provenance[a.parent.provenance], { edge: a.parent.provenance }), a.parent.conflict ? chip(S.conflict, { conflict: 'true' }, 'warn') : null)],
      [F.started, time(a.startedAt)],
      [F.stopped, time(a.stoppedAt)],
      [F.lastEvent, time(a.lastEventAt)],
      [F.starts, String(a.starts)],
      [F.stops, String(a.stops)],
      [F.resumptions, String(a.resumptions)],
      [F.resumeRequests, String(a.resumeRequests)],
      [F.ambiguousStarts, String(a.ambiguousStarts)],
      [F.launch, h(doc, 'span', { class: 'chips' }, a.launchStatus ? h(doc, 'code', { text: a.launchStatus }) : D.notRecorded, a.launchFailed ? chip(D.launchFailed, {}, 'bad') : null)],
      [F.children, data.children.length ? data.children.map(agentLabel).join(', ') : D.noChildren]
    ];
    const dl = h(doc, 'dl', { class: 'fields' }, rows.map(([k, v]) => [h(doc, 'dt', { text: k }), h(doc, 'dd', {}, v)]));
    const timeline = oldestFirst(data.timeline);
    return [
      dl,
      a.state.value === 'stopped' ? h(doc, 'p', { class: 'note', text: S.stopNotSuccess }) : null,
      a.resumeRequests > 0 ? h(doc, 'p', { class: 'note', text: D.resumeRequestsNote }) : null,
      h(doc, 'h3', { text: D.timelineHeading }),
      timeline.length ? h(doc, 'ol', { class: 'timeline', id: 'detail-timeline' }, timeline.map(eventItem)) : h(doc, 'p', { text: D.timelineEmpty }),
      data.timelineTruncated ? h(doc, 'p', { class: 'note', text: D.timelineTruncated }) : null
    ];
  }

  // ---- Activity tab -------------------------------------------------------

  function scopeEntries(data) {
    const sessions = new Map(data.sessions.map(s => [s.handle, s.label]));
    const agents = new Map();
    for (const item of data.activity) {
      if (!sessions.has(item.session)) sessions.set(item.session, item.session);
      for (const handle of [item.agent, item.child]) {
        if (handle && !agents.has(handle)) {
          const known = ui.index.agents.get(handle);
          agents.set(handle, t('activity.agentOption', { session: known ? known.session.label : sessionLabel(item.session), agent: known ? known.agent.label : handle }));
        }
      }
    }
    const entries = [['all', strings.activity.allScopes]];
    if (sessions.size) entries.push({ group: strings.activity.sessionsGroup, options: [...sessions].map(([hd, l]) => [`session:${hd}`, l]) });
    if (agents.size) entries.push({ group: strings.activity.agentsGroup, options: [...agents].map(([hd, l]) => [`agent:${hd}`, l]) });
    return entries;
  }

  function renderActivity() {
    const list = el('activity');
    const more = el('activity-more');
    const empty = emptyState();
    if (empty) {
      fillSelect(doc, el('activity-scope'), [['all', strings.activity.allScopes]]);
      fill(list, emptyBox(empty));
      more.hidden = true;
      setText(el('activity-count'), '');
      setText(el('activity-note'), '');
      return;
    }
    const { data } = ui.agents;
    ui.activity.scope = fillSelect(doc, el('activity-scope'), scopeEntries(data));
    ui.activity.kind = el('activity-kind').value;
    const items = newestFirst(data.activity).filter(activityMatcher(ui.activity));
    if (!items.length) {
      fill(list, data.activity.length
        ? emptyBox(['filtered', strings.activity.filteredEmpty, ''])
        : emptyBox(['empty', strings.activity.empty, '']));
    } else {
      fill(list, h(doc, 'ol', { class: 'timeline' }, items.slice(0, ui.activity.visible).map(eventItem)));
    }
    const shown = Math.min(items.length, ui.activity.visible);
    more.hidden = items.length <= shown;
    more.textContent = t('activity.more', { count: Math.min(ACTIVITY_PAGE, items.length - shown) });
    setText(el('activity-count'), items.length ? t('activity.shownCount', { shown, total: items.length }) : '');
    setText(el('activity-note'), data.activityTruncated ? strings.activity.truncated : '');
  }

  // ---- Wiring -------------------------------------------------------------

  function renderAll(changed = true) {
    renderOverview(changed);
    if (!changed) return;
    renderAgents();
    renderActivity();
  }

  function wire() {
    on(tree(), 'keydown', onTreeKey);
    on(tree(), 'click', onTreeClick);
    on(tree(), 'focusin', event => { const item = event.target.closest?.('[role=treeitem]'); if (item) setRoving(item); });
    on(el('agent-search'), 'input', readFilters);
    for (const id of ['filter-state', 'filter-provenance', 'filter-background']) on(el(id), 'change', readFilters);
    on(el('activity-kind'), 'change', () => { ui.activity.visible = ACTIVITY_PAGE; renderActivity(); });
    on(el('activity-scope'), 'change', () => { ui.activity.visible = ACTIVITY_PAGE; renderActivity(); });
    on(el('activity-more'), 'click', () => { ui.activity.visible += ACTIVITY_PAGE; renderActivity(); });
    on(el('ov-running'), 'click', event => {
      const button = event.target.closest('[data-action=open-agent]');
      if (!button) return;
      onSelectTab('agents');
      openAgent(button.dataset.handle, true);
    });
    const close = () => {
      const handle = ui.selected;
      onCloseDetail();
      const item = [...tree().querySelectorAll('[role=treeitem][data-kind=agent]')].find(i => i.dataset.handle === handle);
      if (item) focusItem(item);
    };
    on(el('detail-close'), 'click', close);
    on(el('agent-detail'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close(); } });
  }

  wire();

  return {
    ui,
    fillStaticText,
    /**
     * Replaces the agents state ({ status, data, error }). When an automatic
     * refresh returns the same data, only the observation time is updated, so
     * focus, open lists and scroll positions are left alone.
     */
    setAgents(next) {
      const signature = JSON.stringify([next.status, next.error, next.data ? { ...next.data, observedAt: '' } : null]);
      const changed = signature !== ui.signature;
      ui.signature = signature;
      ui.agents = next;
      ui.index = indexHandles(next.status === 'ok' ? next.data : null);
      renderAll(changed);
    },
    setDetail: renderDetail,
    /** Project switch: expansion, focus and paging belong to the previous project. */
    resetView() {
      ui.collapsed.clear();
      ui.focusKey = null;
      ui.selected = null;
      ui.signature = null;
      ui.activity.visible = ACTIVITY_PAGE;
    }
  };
}
