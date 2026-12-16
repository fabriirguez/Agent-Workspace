// Agent Workspace view controller (Engineering Command Center, v1.0). Runs
// inside an MCP Apps host iframe and talks to the host through the official
// MCP Apps SDK `App` class.
//
// State ownership and correlation (see docs/ADR-002-sdk-migration.md):
// - A refresh cycle reads `workspace_monitor` and `workspace_agents` for one
//   project, plus the project's tasks and memory when the server provides
//   those tools. Cycles are strictly single-flight: starting one (Refresh, a
//   project switch, an automatic refresh) aborts the running one, and every
//   response is correlated by the SDK (JSON-RPC ids) and a local generation
//   counter, so late results of a superseded cycle are discarded.
// - Host notifications (tool-input / tool-result / tool-cancelled) carry no
//   correlation identifier. They are accepted only while the host owns the
//   view (before any view-initiated cycle) and no such cycle is in flight, and
//   they follow an explicit host-request state (S2-07):
//     initial  -> no host notification yet; one unsolicited result is accepted
//     awaiting -> tool-input received; one result for that project is accepted
//     closed   -> a result or cancellation settled the request; later results
//                 and cancellations are ignored until the next tool-input
//   Limitation: two host calls for the same project that overlap cannot be told
//   apart, because the host provides no request identifier.
//   An accepted host result is followed by an agents-only read for the same
//   project; that follow-up keeps host ownership and a new tool-input aborts it.
// - Payloads are fully validated (strict shared schemas) before any DOM
//   change. A failed part clears that part's project data; a project switch or
//   a new host input clears everything, including the timestamp and the server
//   version. A refresh of the same project keeps the current data on screen
//   until the new results replace it.
// - Capabilities (v1.0): after connecting, `workspace_info` lists the tools the
//   server provides. A panel whose tools are missing shows a "not available"
//   state instead of calling them. Every other domain read is a single-flight
//   resource (ui/kit.mjs) with its own generation; panels own their resources.
// - Agent details (`workspace_agent_detail`) have their own single-flight
//   request with a separate generation; results for another project, another
//   agent or a superseded request are discarded.
// - Automatic refresh (ui/refresh.mjs): on by default, every 10 s (or the
//   preference) while the view is connected and visible, with exponential
//   backoff after errors. While tasks are running, queued or blocked, a second
//   scheduler polls the task list every 5 s with the same rules.
// - Actions that change state are confirmed in the dialog (ui/dialog.mjs)
//   before any tool is called; app-only tools are only called from there.
// - Only dictionary messages are ever displayed: server error texts are shown
//   when they match a known message, everything else maps to a generic one.
// - Teardown and disconnection release timers, pending requests, display-mode
//   requests, the dialog and the resize observer; once disposed, nothing
//   touches the DOM.
import { App, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { leaves, strings, t } from '../i18n/en.mjs';
import { DEFAULT_PROJECT, INFO_TOOL, InfoOutput, MONITOR_TOOL, PROJECTS, ProjectId, parseMonitorOutput } from '../shared/contract.mjs';
import { AGENT_DETAIL_TOOL, AGENTS_TOOL, parseAgentDetailOutput, parseAgentsOutput } from '../shared/agents-contract.mjs';
import { LIMITS as TASK_LIMITS, TASK_CREATE_TOOL, TASKS_TOOL, parseTasksOutput } from '../shared/tasks-contract.mjs';
import { TASK_HANDLE } from '../shared/common-contract.mjs';
import { MEMORY_TOOL, parseMemoryOutput } from '../shared/memory-contract.mjs';
import { INTEGRATIONS_TOOL, parseIntegrationsOutput } from '../shared/integrations-contract.mjs';
import { PROJECTS_TOOL, SETTINGS_TOOL, parseProjectsOutput, parseSettingsOutput } from '../shared/settings-contract.mjs';
import { createAgentsPanel } from './agents-view.mjs';
import { AUTO_REFRESH_MAX_MS, AUTO_REFRESH_MS, createAutoRefresh } from './refresh.mjs';
import { chip, fill, fillSelect, h, setText } from './dom.mjs';
import { ViewError, createBus, createResource, parserOf } from './kit.mjs';
import { createDialog } from './dialog.mjs';
import { createOverviewPanel } from './overview-view.mjs';
import { createTasksPanel, isActiveTask } from './tasks-view.mjs';
import { createKnowledgePanel } from './knowledge-view.mjs';
import { createMemoryPanel } from './memory-view.mjs';
import { createReportsPanel } from './reports-view.mjs';
import { createIntegrationsPanel } from './integrations-view.mjs';
import { createSettingsPanel } from './settings-view.mjs';

const REQUEST_TIMEOUT_MS = 20000;
const INITIAL_DATA_GRACE_MS = 2500;
export const TASK_POLL_MS = 5000;
export const SIDEBAR_MIN_WIDTH = 900;
export const TABS = Object.freeze(['overview', 'agents', 'tasks', 'activity', 'knowledge', 'memory', 'reports', 'integrations', 'settings']);
const parseInfo = parserOf(InfoOutput);

// Server messages the view may display verbatim: dictionary error messages of
// every namespace. Anything else is shown as a generic error.
const KNOWN_SERVER_MESSAGES = new Set(leaves(strings).filter(([k]) => k.startsWith('errors.') || k.includes('.errors.')).map(([, v]) => v));

export function createMonitorView({
  doc = globalThis.document,
  version = '0.0.0',
  embedded = globalThis.window ? globalThis.window.parent !== globalThis.window : false,
  timers = globalThis,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  initialDataGraceMs = INITIAL_DATA_GRACE_MS,
  autoRefreshMs = AUTO_REFRESH_MS,
  maxBackoffMs = AUTO_REFRESH_MAX_MS,
  taskPollMs = TASK_POLL_MS
} = {}) {
  const el = id => doc.getElementById(id);
  const state = {
    connection: 'connecting',
    owner: 'host',
    generation: 0,
    inflight: null,
    host: { phase: 'initial', project: null },
    displayRequest: null,
    project: null,
    data: null,
    agents: { status: 'idle', data: null, error: null },
    detail: null,
    detailGeneration: 0,
    serverVersion: null,
    disposed: false,
    graceTimer: null,
    stopResize: null,
    tab: 'overview',
    caps: { status: 'idle', tools: new Set() },
    projects: null,           // validated workspace_projects data, or null (not read yet)
    defaultProject: null,
    ready: null,              // the running or last bootstrap (capabilities, registry)
    cycles: 0,                // incremented by every cycle; a later cycle supersedes a waiting one
    hostTheme: null,
    prefs: null,
    prefsApplied: false,
    userProject: false,
    actions: null             // AbortController of panel actions (aborted on release)
  };

  // autoResize is disabled so the observer's disposer can be kept for teardown.
  const app = new App({ name: strings.app.name, version }, { availableDisplayModes: ['inline', 'fullscreen'] }, { autoResize: false });

  const stateLabel = s => strings.sessionState[s] ?? strings.sessionState.unknown;
  const kindLabel = k => strings.kind[k] ?? strings.kind.unknown;
  const visible = () => doc.visibilityState !== 'hidden';
  const connected = () => !state.disposed && state.connection === 'connected';
  const has = tool => connected() && state.caps.status === 'ok' && state.caps.tools.has(tool);

  // DOM listeners are removed on dispose through this signal.
  // The controller must come from the document's realm (identical in browsers).
  const listeners = new (doc.defaultView?.AbortController ?? AbortController)();
  const on = (node, type, fn, options = {}) => node.addEventListener(type, fn, { signal: listeners.signal, ...options });
  const bus = createBus();
  const dialog = createDialog({ doc, on });

  const panel = createAgentsPanel({
    doc,
    on,
    onOpenDetail: (handle, opts) => { requestDetail(handle, opts); },
    onCloseDetail: () => closeDetail(),
    onSelectTab: name => selectTab(name),
    onOpenTask: handle => { selectTab('tasks'); panels.tasks.open(handle, { focus: true }); }
  });

  const auto = createAutoRefresh({
    timers,
    baseMs: autoRefreshMs,
    maxMs: maxBackoffMs,
    canRun: () => connected() && visible() && state.inflight === null,
    onFire: autoFire,
    onChange: renderAutoStatus
  });

  // ---- Domain resources owned by the controller -------------------------------

  const describe = e => describeError(e);
  const resources = {
    info: createResource({ describe }),
    projects: createResource({ describe }),
    settings: createResource({ describe, onChange: s => { if (s.status === 'ok') applyPreferences(s.data.preferences); bus.emit('settings'); } }),
    integrations: createResource({ describe, onChange: () => bus.emit('integrations') }),
    tasks: createResource({ describe, onChange: () => { bus.emit('tasks'); scheduleTaskPoll(); } }),
    memory: createResource({ describe, onChange: () => bus.emit('memory') })
  };

  const taskPoll = createAutoRefresh({
    timers,
    baseMs: taskPollMs,
    maxMs: maxBackoffMs,
    canRun: () => connected() && visible() && auto.enabled && state.inflight === null && !resources.tasks.busy && tasksActive(),
    onFire: pollTasks
  });

  // ---- Panel context ----------------------------------------------------------

  const ctx = {
    doc,
    on,
    bus,
    ViewError,
    resources,
    panels: {},
    connected,
    disposed: () => state.disposed,
    has,
    capsStatus: () => state.caps.status,
    project: () => currentProject(),
    projects: () => projectList(),
    projectsKnown: () => state.projects !== null || resources.info.state.status === 'ok',
    projectCard: id => state.projects?.projects.find(p => p.id === id) ?? null,
    projectLabel: id => projectList().find(p => p.id === id)?.label ?? (state.data?.project === id ? state.data.projectLabel : id),
    profiles: () => (resources.settings.state.status === 'ok' ? resources.settings.state.data.agentProfiles : []),
    adminCommand: () => (resources.settings.state.status === 'ok' ? resources.settings.state.data.adminCommand : null),
    agentsState: () => state.agents,
    describeError,
    read,
    confirm: opts => dialog.confirm(opts),
    message: (text, level) => setMessage(text, level),
    selectTab: (name, opts) => selectTab(name, opts),
    canDownload: () => Boolean(connected() && app.getHostCapabilities()?.downloadFile),
    download,
    copy,
    settingsChanged: data => {
      resources.settings.put('settings', data);
      applyPreferences(data.preferences, { explicit: true });
      loadProjects();
    },
    reload: {
      tasks: () => loadTasks(currentProject()),
      memory: () => loadMemory(currentProject()),
      settings: () => loadSettings(),
      projects: () => loadProjects(),
      integrations: opts => loadIntegrations(opts)
    }
  };

  const panels = ctx.panels;
  panels.overview = createOverviewPanel(ctx);
  panels.tasks = createTasksPanel(ctx);
  panels.knowledge = createKnowledgePanel(ctx);
  panels.memory = createMemoryPanel(ctx);
  panels.reports = createReportsPanel(ctx);
  panels.integrations = createIntegrationsPanel(ctx);
  panels.settings = createSettingsPanel(ctx);
  // Activity shows the agent timeline (ui/agents-view.mjs) and the task events (ui/tasks-view.mjs).
  panels.activity = { fillStaticText() {}, render() {}, activate() { if (resources.tasks.state.status === 'idle') loadTasks(currentProject()); } };
  const PROJECT_PANELS = ['tasks', 'knowledge', 'memory', 'reports'];

  bus.on('tasks', () => { panels.tasks.onTasks(); panels.overview.render(); panels.reports.render(); renderBadges(); });
  bus.on('memory', () => { panels.memory.render(); panels.overview.render(); renderBadges(); });
  bus.on('integrations', () => { panels.integrations.render(); panels.overview.render(); });
  bus.on('settings', () => { panels.settings.render(); panels.tasks.render(); });
  bus.on('projects', () => { panels.tasks.render(); panels.overview.render(); });
  bus.on('caps', () => { renderAll(); renderFooter(); });

  function renderAll() {
    if (state.disposed) return;
    for (const p of Object.values(panels)) p.render();
    renderBadges();
  }

  // ---- Static text and shell ----------------------------------------------------

  function fillStaticText() {
    doc.title = strings.app.name;
    // Project names are proper nouns from the registry (i18n exception).
    renderProjectOptions();
    el('project').value = DEFAULT_PROJECT;
    const map = {
      'app-name': strings.app.name, 'app-subtitle': strings.app.subtitle, 'app-version': t('app.version', { version }),
      refresh: strings.controls.refresh, expand: strings.controls.expand, 'auto-label': strings.autoRefresh.label,
      'label-total': strings.metrics.total, 'label-idle': strings.metrics.idle,
      'sessions-heading': strings.sessions.heading, 'sessions-hint': strings.sessions.hint,
      'reports-heading': strings.reports.heading, report: strings.reports.empty, 'reports-body': strings.reports.body,
      'ov-cli': strings.overview.notLoaded, 'project-label': strings.controls.project,
      'footer-readonly': strings.footer.readOnly, 'footer-hierarchy': strings.footer.hierarchy, stamp: strings.status.neverQueried,
      'dialog-cancel': strings.shell.dialog.cancel, 'dialog-confirm': strings.shell.dialog.confirm
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('tabs').setAttribute('aria-label', strings.controls.views);
    for (const b of doc.querySelectorAll('[data-tab]')) b.querySelector('.tab-label').textContent = strings.tabs[b.dataset.tab];
    panel.fillStaticText();
    for (const p of Object.values(panels)) p.fillStaticText();
    renderAutoStatus();
  }

  /**
   * Projects for the selector: the registry's active projects once loaded,
   * else the projects workspace_info reported, else the built-in set (empty).
   */
  function projectList() {
    if (state.projects) return state.projects.projects.filter(p => p.active).map(p => ({ id: p.id, label: p.label }));
    const info = resources.info.state;
    if (info.status === 'ok') return info.data.projects.map(p => ({ id: p.id, label: p.label }));
    return PROJECTS.map(p => ({ id: p.id, label: p.label }));
  }

  /**
   * Fills the project selector. The shown project stays listed (for example a
   * host-selected project that is not active), so the selector never
   * misrepresents what is displayed.
   */
  function renderProjectOptions(shown = state.project ?? el('project').value) {
    if (state.disposed) return;
    const select = el('project');
    const list = projectList();
    if (shown && !list.some(p => p.id === shown)) list.push({ id: shown, label: state.data?.project === shown ? state.data.projectLabel : shown });
    fillSelect(doc, select, list.map(p => [p.id, p.label]), shown || DEFAULT_PROJECT);
    if (shown) select.value = shown;
  }

  function ensureProjectOption(project) {
    if (![...el('project').options].some(o => o.value === project)) renderProjectOptions(project);
    el('project').value = project;
  }

  const currentProject = () => state.project ?? (el('project').value || DEFAULT_PROJECT);

  function updateLayout() {
    if (state.disposed) return;
    const width = doc.defaultView?.innerWidth ?? 0;
    const layout = width >= SIDEBAR_MIN_WIDTH ? 'sidebar' : 'tabs';
    const shell = el('shell');
    if (shell.dataset.layout === layout) return;
    shell.dataset.layout = layout;
    el('tabs').setAttribute('aria-orientation', layout === 'sidebar' ? 'vertical' : 'horizontal');
  }

  function renderBadges() {
    if (state.disposed) return;
    const tasks = has(TASKS_TOOL) && resources.tasks.state.status === 'ok' ? resources.tasks.state.data : null;
    const memory = has(MEMORY_TOOL) && resources.memory.state.status === 'ok' ? resources.memory.state.data : null;
    const badge = (tab, count, key) => {
      const node = el(`tab-${tab}`).querySelector('.nav-badge');
      const show = count > 0;
      node.hidden = !show;
      fill(node, show ? [h(doc, 'span', { 'aria-hidden': 'true', text: String(count) }), h(doc, 'span', { class: 'sr-only', text: t(key, { count }) })] : null);
    };
    badge('tasks', tasks?.counts['awaiting-approval'] ?? 0, 'shell.nav.approvalsBadge');
    badge('memory', memory?.pending.length ?? 0, 'shell.nav.proposalsBadge');
  }

  function renderFooter() {
    if (state.disposed) return;
    setText(el('footer-readonly'), has(TASK_CREATE_TOOL) ? strings.footer.tasks : strings.footer.readOnly);
  }

  // ---- Theme and preferences -------------------------------------------------------

  /** Host theme, overridden by the `preferences.theme` setting when it is not "system". */
  function applyTheme() {
    if (state.disposed) return;
    const pref = state.prefs?.theme ?? 'system';
    const theme = pref === 'light' || pref === 'dark' ? pref : state.hostTheme;
    const root = doc.documentElement;
    if (theme) { root.setAttribute('data-theme', theme); root.style.colorScheme = theme; }
    else { root.removeAttribute('data-theme'); root.style.colorScheme = ''; }
    root.dataset.themePreference = pref;
  }

  /**
   * Applies saved preferences. The theme and interval always follow them; the
   * automatic-refresh switch and the default project only on first load or
   * when the owner saves them, so a session choice is not overridden by a re-read.
   */
  function applyPreferences(prefs, { explicit = false } = {}) {
    if (state.disposed || !prefs) return;
    state.prefs = prefs;
    applyTheme();
    auto.setBase(prefs.refreshSeconds * 1000);
    if (!state.prefsApplied || explicit) {
      state.prefsApplied = true;
      el('auto-refresh').checked = prefs.autoRefresh;
      auto.setEnabled(prefs.autoRefresh && connected());
      if (!prefs.autoRefresh) taskPoll.stop();
      if (!state.defaultProject) state.defaultProject = prefs.defaultProject;
      applyDefaultProject();
    }
    renderAutoStatus();
  }

  /**
   * Refreshes the selector options. Before the owner or the host picked a
   * project, it shows the configured default (or the first listed project
   * when the shown one is not in the registry).
   */
  function applyDefaultProject() {
    if (state.disposed) return;
    const free = !state.userProject && state.project === null && state.owner === 'host' && state.host.phase === 'initial' && !state.data;
    const before = el('project').value;
    const list = projectList();
    const has = id => list.some(p => p.id === id);
    const pick = !free ? null : has(state.defaultProject) ? state.defaultProject : has(before) ? before : list[0]?.id ?? null;
    renderProjectOptions(pick ?? undefined);
    if (pick && pick !== before) {
      // Data read for the previous selection belongs to another project.
      resetProjectData();
      activatePanel();
    }
  }

  // ---- Connection, messages and controls ------------------------------------------------

  // Every DOM-mutating helper returns early once the view is disposed.
  function setConnection(next) {
    if (state.disposed) return;
    state.connection = next;
    const badge = el('connection');
    badge.dataset.state = next;
    badge.textContent = strings.connection[next];
    updateControls();
    renderAutoStatus();
  }

  /** Unchanged text is not rewritten, so the live region does not repeat itself on every automatic refresh. */
  function setMessage(text, level = 'info') {
    if (state.disposed) return;
    const m = el('message');
    setText(m, text);
    m.dataset.level = level;
  }

  function updateControls() {
    if (state.disposed) return;
    const isConnected = state.connection === 'connected';
    const loading = state.inflight !== null;
    // The selector stays enabled while loading: switching aborts the request.
    el('project').disabled = !isConnected;
    el('refresh').disabled = !isConnected || loading;
    el('refresh').textContent = loading ? strings.controls.refreshing : strings.controls.refresh;
    el('refresh').setAttribute('aria-busy', String(loading));
    el('auto-refresh').disabled = !isConnected;
  }

  function renderAutoStatus() {
    if (state.disposed) return;
    const A = strings.autoRefresh;
    const seconds = Math.round(auto.delay / 1000);
    let text;
    if (!auto.enabled) text = A.off;
    else if (state.connection !== 'connected') text = A.disconnected;
    else if (!visible()) text = A.hidden;
    else if (auto.failures > 0) text = t('autoRefresh.backoff', { seconds });
    else if (tasksActive()) text = t('autoRefresh.everyWithTasks', { seconds, taskSeconds: Math.round(taskPoll.delay / 1000) });
    else text = t('autoRefresh.every', { seconds });
    setText(el('auto-status'), text);
  }

  function applyHostContext(ctxValue) {
    if (state.disposed) return;
    const hc = ctxValue ?? {};
    if (hc.theme === 'light' || hc.theme === 'dark') { state.hostTheme = hc.theme; applyTheme(); }
    const vars = hc.styles?.variables;
    if (vars && typeof vars === 'object') applyHostStyleVariables(vars, doc.documentElement);
    const fonts = hc.styles?.css?.fonts;
    if (typeof fonts === 'string' && fonts) applyHostFonts(fonts);
    if ('availableDisplayModes' in hc || 'displayMode' in hc) {
      state.displayModes = hc.availableDisplayModes ?? state.displayModes;
      state.displayMode = hc.displayMode ?? state.displayMode;
    }
    const canExpand = Array.isArray(state.displayModes) && state.displayModes.includes('fullscreen') && state.displayMode !== 'fullscreen';
    el('expand').hidden = !canExpand;
  }

  // ---- Session monitor data --------------------------------------------------------------

  function renderKnowledge(container, knowledge) {
    container.replaceChildren();
    for (const [key, file] of [['graph', 'graph.json'], ['report', 'GRAPH_REPORT.md'], ['viewer', 'graph.html']]) {
      const v = knowledge[key];
      container.append(h(doc, 'div', { class: 'knowledge-row' }, h(doc, 'code', { text: file }),
        h(doc, 'span', { text: v === true ? strings.knowledge.detected : v === false ? strings.knowledge.notDetected : strings.knowledge.notVerified })));
    }
  }

  /** Clears the Claude Code session data (workspace_monitor), including metadata. */
  function invalidateMonitor(stamp = strings.status.noSuccessfulQuery) {
    if (state.disposed) return;
    state.data = null;
    state.serverVersion = null;
    el('total').textContent = strings.metrics.empty;
    el('idle').textContent = strings.metrics.empty;
    el('sessions').replaceChildren();
    panels.knowledge.setArtifacts(null);
    el('report').textContent = strings.reports.empty;
    el('ov-cli').textContent = strings.overview.notLoaded;
    el('ov-knowledge').replaceChildren();
    el('stamp').textContent = stamp;
    el('server-version').textContent = '';
  }

  /** Replaces the agent data (workspace_agents) shown by the Overview, Agents and Activity panels. */
  function setAgents(status, data = null, error = null) {
    if (state.disposed) return;
    state.agents = { status, data, error };
    panel.setAgents(state.agents);
    panels.overview.render();
  }

  /** Clears every piece of project-derived information, including metadata. */
  function invalidate(stamp = strings.status.noSuccessfulQuery, agentsStatus = 'idle') {
    if (state.disposed) return;
    invalidateMonitor(stamp);
    closeDetail();
    panel.resetView();
    setAgents(agentsStatus);
    resetProjectData();
    activatePanel();
  }

  /** Clears the domain data of the selected project (tasks, memory, knowledge, reports). */
  function resetProjectData() {
    resources.tasks.reset();
    resources.memory.reset();
    taskPoll.stop();
    for (const name of PROJECT_PANELS) panels[name].reset();
  }

  function renderEmpty(container, title, body) {
    container.replaceChildren(h(doc, 'div', { class: 'card empty' }, h(doc, 'strong', { text: title }), h(doc, 'p', { text: body })));
  }

  /** Validates a CallToolResult with `parse`; returns parsed data or throws ViewError. */
  function parseResult(result, parse = parseMonitorOutput) {
    if (!result || typeof result !== 'object') throw new ViewError(strings.status.unrecognized);
    if (result.isError) {
      const text = Array.isArray(result.content) ? result.content.find(c => c?.type === 'text')?.text : undefined;
      throw new ViewError(KNOWN_SERVER_MESSAGES.has(text) ? text : strings.status.serverError);
    }
    let candidate = result.structuredContent;
    if (candidate === undefined) {
      const text = Array.isArray(result.content) ? result.content.find(c => c?.type === 'text')?.text : undefined;
      try { candidate = text ? JSON.parse(text) : undefined; } catch { candidate = undefined; }
    }
    const data = parse(candidate);
    if (!data) throw new ViewError(strings.status.unrecognized);
    return data;
  }

  const versionMessage = server => [t('app.versionMismatch', { ui: version, server }), 'error'];
  const monitorMessage = data => (data.app.version !== version
    ? versionMessage(data.app.version)
    : [data.sessions.length ? strings.status.realData : strings.status.emptyRoot, 'ok']);

  /** Renders already-validated monitor data. No validation happens past this point. */
  function commit(data, { announce = true } = {}) {
    if (state.disposed) return;
    state.data = data;
    state.project = data.project;
    ensureProjectOption(data.project);
    const idle = data.sessions.filter(s => s.status === 'idle').length;
    el('total').textContent = String(data.sessions.length);
    el('idle').textContent = String(idle);

    const list = el('sessions');
    if (data.sessions.length === 0) {
      renderEmpty(list, strings.sessions.emptyTitle, strings.sessions.emptyBody);
    } else {
      // Sessions may later carry their origin and task (sessions launched by
      // Agent Workspace); both are optional and only shown when present.
      list.replaceChildren(...data.sessions.map(s => h(doc, 'div', { class: 'card session', dataset: { origin: s.origin ?? null } },
        h(doc, 'div', {},
          h(doc, 'strong', { text: s.label }),
          h(doc, 'p', { text: kindLabel(s.kind) }),
          s.origin === 'agent-workspace' ? chip(doc, strings.sessions.launchedByWorkspace, { origin: 'agent-workspace' }) : null,
          typeof s.task === 'string' && TASK_HANDLE.test(s.task)
            ? h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-task', handle: s.task }, text: t('sessions.task', { handle: s.task }) }) : null),
        h(doc, 'span', { class: 'status', dataset: { state: s.status }, text: stateLabel(s.status) }))));
    }

    panels.knowledge.setArtifacts(data.knowledge);
    renderKnowledge(el('ov-knowledge'), data.knowledge);
    el('ov-cli').textContent = t('overview.cliSessions', { total: data.sessions.length, idle });

    const time = new Date(data.observedAt).toLocaleString();
    el('report').textContent = [
      data.projectLabel,
      t('reports.queriedAt', { time }),
      t('reports.sessionCount', { count: data.sessions.length }),
      ...data.sessions.map(s => t('reports.sessionLine', { label: s.label, kind: kindLabel(s.kind), state: stateLabel(s.status) }))
    ].join('\n');
    el('stamp').textContent = t('status.lastQuery', { time });

    state.serverVersion = data.app.version;
    el('server-version').textContent = t('app.serverVersion', { version: data.app.version });
    if (announce) setMessage(...monitorMessage(data));
  }

  /** Maps any failure to a dictionary message; raw host or SDK text is never shown. */
  function describeError(e) {
    if (e instanceof ViewError) return e.message;
    const msg = typeof e?.message === 'string' ? e.message : '';
    if (e?.name === 'AbortError' || /abort|cancel/i.test(msg)) return strings.status.cancelled;
    if (/timed? ?out|timeout/i.test(msg)) return strings.connection.hostTimeout;
    return strings.connection.hostError;
  }

  // async: a synchronous SDK failure becomes a rejection handled by the caller.
  const callTool = async (name, args, signal) => app.callServerTool({ name, arguments: args }, { signal, timeout: requestTimeoutMs });

  /**
   * Calls a tool and validates its result. `project`, when given, must match
   * the result's project. Without a signal the call belongs to the panel
   * actions, which are aborted on teardown and disconnection.
   */
  async function read(name, args, parse, signal, project = null) {
    if (!connected()) throw new ViewError(strings.shell.capability.disconnectedTitle);
    const result = await callTool(name, args, signal ?? (state.actions ??= new AbortController()).signal);
    const data = parseResult(result, parse);
    if (project !== null && data.project !== project) throw new ViewError(strings.status.mismatchedResult);
    return data;
  }

  // ---- Domain loads ---------------------------------------------------------------

  function loadTasks(project) {
    if (!has(TASKS_TOOL) || !project) return Promise.resolve(null);
    const args = { project, limit: TASK_LIMITS.listMax };
    return resources.tasks.load(`tasks:${project}`, signal => read(TASKS_TOOL, args, parseTasksOutput, signal, project));
  }

  function loadMemory(project) {
    if (!has(MEMORY_TOOL) || !project) return Promise.resolve(null);
    const args = panels.memory.args(project);
    return resources.memory.load(JSON.stringify(args), signal => read(MEMORY_TOOL, args, parseMemoryOutput, signal, project));
  }

  function loadSettings() {
    if (!has(SETTINGS_TOOL)) return Promise.resolve(null);
    return resources.settings.load('settings', signal => read(SETTINGS_TOOL, {}, parseSettingsOutput, signal));
  }

  async function loadProjects() {
    if (!has(PROJECTS_TOOL)) return null;
    const r = await resources.projects.load('projects', signal => read(PROJECTS_TOOL, { includeInactive: false }, parseProjectsOutput, signal));
    if (state.disposed || !r || r.status !== 'ok') return r;
    state.projects = r.data;
    state.defaultProject = r.data.defaultProject ?? state.defaultProject;
    applyDefaultProject();
    bus.emit('projects');
    return r;
  }

  function loadIntegrations({ refresh = false, ifIdle = false } = {}) {
    if (!has(INTEGRATIONS_TOOL)) return Promise.resolve(null);
    if (ifIdle && resources.integrations.state.status !== 'idle') return Promise.resolve(null);
    const args = { refresh };
    const pending = resources.integrations.load('integrations', signal => read(INTEGRATIONS_TOOL, args, parseIntegrationsOutput, signal));
    panels.integrations.render();
    return pending;
  }

  /** Reads what this server provides, then the registry and the settings. */
  function bootstrap() {
    state.ready = readCapabilities();
    return state.ready;
  }

  async function readCapabilities() {
    if (!connected()) return;
    state.caps = { status: 'loading', tools: new Set() };
    bus.emit('caps');
    const r = await resources.info.load('info', signal => read(INFO_TOOL, {}, parseInfo, signal));
    if (!r || !connected()) return;
    state.caps = r.status === 'ok' ? { status: 'ok', tools: new Set(r.data.tools) } : { status: 'error', tools: new Set() };
    bus.emit('caps');
    if (state.caps.status !== 'ok') return;
    // The registered projects are known now, even without the registry tool.
    applyDefaultProject();
    loadSettings();
    // The registry decides the default project before project data is read.
    await loadProjects();
    if (!connected()) return;
    // A project already shown gets its domain data now: cycles that ran before
    // the capabilities were known skipped these reads.
    if (state.project) { loadTasks(state.project); loadMemory(state.project); }
    activatePanel();
  }

  // ---- Task polling ------------------------------------------------------------------

  function tasksActive() {
    const s = resources.tasks.state;
    return has(TASKS_TOOL) && s.status === 'ok' && s.data.tasks.some(isActiveTask);
  }

  function scheduleTaskPoll() {
    if (state.disposed) return;
    if (tasksActive()) {
      if (!taskPoll.armed && !resources.tasks.busy) taskPoll.arm();
    } else taskPoll.stop();
    renderAutoStatus();
  }

  async function pollTasks() {
    if (!connected()) return;
    const r = await loadTasks(currentProject());
    if (state.disposed || !r) return;
    if (r.status === 'ok') taskPoll.succeeded(); else taskPoll.failed();
    panels.tasks.refreshDetail();
    // Re-armed here so the delay reflects this poll's outcome (backoff).
    if (tasksActive()) taskPoll.arm(); else taskPoll.stop();
    renderAutoStatus();
  }

  // ---- Refresh cycles ------------------------------------------------------------------

  /**
   * One refresh cycle for `project`. origin: "user" (Refresh, project switch,
   * API), "auto" (timer) or "follow-up" (agents only, after a host result).
   * Never throws.
   */
  async function runCycle(project, { origin = 'user' } = {}) {
    if (state.disposed || state.connection !== 'connected') return;
    const ticket = ++state.cycles;
    const followUp = origin === 'follow-up';
    const claim = () => {
      state.owner = 'user';
      state.host = { phase: 'closed', project: null };
    };
    // The owner acted: host notifications no longer apply, even while the registry is read below.
    if (origin === 'user') claim();
    if (!project) {
      // No project is built in: read the registry again (a project may have
      // been registered since, or the last read failed), then use its default.
      await (state.caps.status === 'error' ? bootstrap() : state.caps.status === 'ok' ? loadProjects() : state.ready);
      // A cycle started meanwhile (a project choice, another refresh) wins.
      if (state.disposed || state.connection !== 'connected' || ticket !== state.cycles) return;
      // A host request that arrived meanwhile keeps priority over an automatic refresh.
      if (origin === 'auto' && state.owner === 'host' && state.host.phase === 'awaiting') { auto.arm(); return; }
      const list = projectList();
      project = list.some(p => p.id === state.defaultProject) ? state.defaultProject : currentProject() || list[0]?.id || null;
      if (!project) {
        const info = resources.info.state;
        setMessage(info.status === 'error' ? info.error : t('errors.noProjects'), info.status === 'error' ? 'error' : 'info');
        auto.arm();   // the automatic refresh keeps looking for a first project
        return;
      }
    }
    if (!followUp) claim();
    state.inflight?.controller.abort();
    auto.stop();
    taskPoll.stop();
    const gen = ++state.generation;
    const controller = new AbortController();
    state.inflight = { gen, project, controller, followUp };
    if (project !== state.project) {
      state.project = project;
      invalidate(strings.status.neverQueried);
    }
    ensureProjectOption(project);
    if (state.agents.status !== 'ok') setAgents('loading');
    if (origin === 'user') setMessage(strings.status.querying);
    updateControls();
    if (origin === 'user') {
      if (state.caps.status === 'error') bootstrap();
      else if (state.caps.status === 'ok') { loadProjects(); panels[state.tab]?.refresh?.(); if (state.tab === 'overview') loadIntegrations(); }
    }

    const current = () => !state.disposed && gen === state.generation;
    let monitorError = null;
    let agentsError = null;
    let domainError = null;
    let monitorData = null;
    let agentsData = null;

    const monitorPart = followUp ? null : callTool(MONITOR_TOOL, { project }, controller.signal).then(result => {
      if (!current()) return;
      const data = parseResult(result, parseMonitorOutput);
      if (data.project !== project) throw new ViewError(strings.status.mismatchedResult);
      monitorData = data;
      commit(data, { announce: false });
    }).catch(e => {
      if (!current()) return;
      monitorError = e;
      invalidateMonitor();
    });

    const agentsPart = callTool(AGENTS_TOOL, { project }, controller.signal).then(result => {
      if (!current()) return;
      const data = parseResult(result, parseAgentsOutput);
      if (data.project !== project) throw new ViewError(strings.status.mismatchedResult);
      agentsData = data;
      setAgents('ok', data);
    }).catch(e => {
      if (!current()) return;
      agentsError = e;
      closeDetail();
      setAgents('error', null, describeError(e));
    });

    // Domain parts: each resource is single-flight; a failure clears only its data.
    const domain = [[loadTasks, strings.shell.features.tasks], [loadMemory, strings.shell.features.memory]].map(([load, part]) => load(project).then(r => {
      if (current() && r?.status === 'error' && !domainError) domainError = t('shell.status.partFailed', { part, message: r.error });
    }));

    await Promise.all([monitorPart, agentsPart, ...domain]);
    if (state.inflight?.gen === gen) state.inflight = null;
    if (!current()) {
      if (!state.disposed) updateControls();
      return; // superseded or disposed: whoever replaced this cycle decides what follows
    }

    if (monitorError) setMessage(describeError(monitorError), 'error');
    else if (agentsError) setMessage(t('status.agentsFailed', { message: describeError(agentsError) }), 'error');
    else if (domainError) setMessage(domainError, 'error');
    else if (monitorData && monitorData.app.version !== version) setMessage(...versionMessage(monitorData.app.version));
    else if (agentsData.app.version !== version) setMessage(...versionMessage(agentsData.app.version));
    else if (monitorData) setMessage(...monitorMessage(monitorData));

    if (monitorError || agentsError || domainError) auto.failed(); else auto.succeeded();
    updateControls();
    auto.arm();
    scheduleTaskPoll();
    // An open detail follows the refreshed data (same project, same handle).
    // A detail request still in flight is left to finish: restarting it on
    // every cycle could abort a slow request forever (single flight).
    if (agentsData && state.detail && state.detail.project === project && !state.detail.controller) requestDetail(state.detail.handle);
  }

  function autoFire() {
    if (state.disposed) return;
    // A host request is being answered; its result keeps priority.
    if (state.owner === 'host' && state.host.phase === 'awaiting') { auto.arm(); return; }
    runCycle(currentProject(), { origin: 'auto' });
  }

  async function requestDetail(handle, { focus = false, reveal = false } = {}) {
    if (state.disposed || state.connection !== 'connected' || state.agents.status !== 'ok') return;
    const project = state.agents.data.project;
    state.detail?.controller?.abort();
    const gen = ++state.detailGeneration;
    const controller = new AbortController();
    const same = state.detail && state.detail.handle === handle && state.detail.project === project && state.detail.status === 'ok';
    // Refreshing an open detail keeps the shown data until the new one arrives.
    state.detail = { handle, project, controller, status: same ? 'ok' : 'loading', data: same ? state.detail.data : null, error: null };
    if (!same || focus || reveal) panel.setDetail(state.detail, { focus, reveal });
    let next;
    try {
      const result = await callTool(AGENT_DETAIL_TOOL, { project, agent: handle }, controller.signal);
      if (state.disposed || gen !== state.detailGeneration) return;
      const data = parseResult(result, parseAgentDetailOutput);
      if (data.project !== project || (data.agent !== null && data.agent.handle !== handle)) throw new ViewError(strings.status.mismatchedResult);
      // Handles are stable, but after retention a withdrawn handle could name
      // another agent: the result must be in the session the tree shows for it.
      const listed = state.agents.data?.project === project ? findAgentSession(state.agents.data, handle) : null;
      if (listed && data.session !== null && data.session.handle !== listed) throw new ViewError(strings.status.mismatchedResult);
      next = { handle, project, controller: null, status: 'ok', data, error: null };
    } catch (e) {
      if (state.disposed || gen !== state.detailGeneration) return;
      next = { handle, project, controller: null, status: 'error', data: null, error: describeError(e) };
    }
    state.detail = next;
    panel.setDetail(next);
  }

  function findAgentSession(data, handle) {
    for (const s of data.sessions) if (s.agents.some(a => a.handle === handle)) return s.handle;
    return null;
  }

  function closeDetail() {
    state.detail?.controller?.abort();
    state.detailGeneration += 1;
    state.detail = null;
    if (!state.disposed) panel.setDetail(null);
  }

  function hostMayUpdate() {
    return !state.disposed && state.owner === 'host' && (state.inflight === null || state.inflight.followUp);
  }

  function onToolInput(params) {
    if (!hostMayUpdate()) return;
    if (state.inflight) { abortInflight(); updateControls(); auto.arm(); }
    const requested = params?.arguments?.project;
    const project = requested ?? state.defaultProject ?? DEFAULT_PROJECT;
    // Any well-formed project id is accepted; the result must then match it.
    // Without one (no argument, registry not read yet) the server's default answers.
    state.host = { phase: 'awaiting', project: ProjectId.safeParse(project).success ? project : null, serverDefault: requested === undefined && !project };
    state.project = state.host.project;
    invalidate(strings.status.neverQueried);
    if (state.host.project) ensureProjectOption(state.host.project);
    setMessage(strings.status.waiting);
  }

  function onToolResult(result) {
    if (!hostMayUpdate() || state.host.phase === 'closed') return; // unsolicited, late or cancelled
    const { phase, project, serverDefault } = state.host;
    state.host = { phase: 'closed', project: null };
    let data;
    try {
      data = parseResult(result);
      if (phase === 'awaiting' && !serverDefault && data.project !== project) throw new ViewError(strings.status.mismatchedResult);
    } catch (e) {
      invalidate();
      setMessage(describeError(e), 'error');
      return;
    }
    if (data.project !== state.project) {
      state.project = data.project;
      invalidate(strings.status.neverQueried);
    }
    commit(data);
    runCycle(data.project, { origin: 'follow-up' });
  }

  function onToolCancelled() {
    if (!hostMayUpdate() || state.host.phase === 'closed') return;
    state.host = { phase: 'closed', project: null };
    invalidate();
    setMessage(strings.status.cancelled, 'error');
  }

  async function requestExpand() {
    if (state.disposed || state.connection !== 'connected') return;
    state.displayRequest?.abort();
    const controller = new AbortController();
    state.displayRequest = controller;
    try {
      const r = await app.requestDisplayMode({ mode: 'fullscreen' }, { signal: controller.signal });
      if (state.disposed || controller.signal.aborted) return;
      applyHostContext({ displayMode: r.mode });
    } catch (e) {
      if (state.disposed || controller.signal.aborted) return;
      setMessage(describeError(e), 'error');
    } finally {
      if (state.displayRequest === controller) state.displayRequest = null;
    }
  }

  // ---- Downloads and clipboard -------------------------------------------------------------

  /** Asks the host to save a text file (MCP Apps ui/download-file); only offered when supported. */
  async function download({ fileName, mimeType, text }) {
    if (!ctx.canDownload()) return;
    try {
      const r = await app.downloadFile({ contents: [{ type: 'resource', resource: { uri: `file:///${fileName}`, mimeType, text } }] },
        { signal: (state.actions ??= new AbortController()).signal });
      if (state.disposed) return;
      if (r?.isError) setMessage(strings.shell.actions.downloadDenied, 'error');
      else setMessage(t('shell.actions.downloadRequested', { file: fileName }), 'ok');
    } catch (e) {
      if (!state.disposed) setMessage(describeError(e), 'error');
    }
  }

  /** Copies to the clipboard; where it is blocked, shows the text selected in `area` for manual copy. */
  async function copy(text, area) {
    const clipboard = doc.defaultView?.navigator?.clipboard;
    if (typeof clipboard?.writeText === 'function') {
      try {
        await clipboard.writeText(text);
        if (state.disposed) return;
        if (area) fill(area);
        setMessage(strings.shell.actions.copied, 'ok');
        return;
      } catch { /* blocked by the host sandbox: fall back to manual copy */ }
    }
    if (state.disposed || !area) return;
    // Manual copy: the raw text stays collapsed until it is opened, then it is selected.
    const box = h(doc, 'textarea', { class: 'copy-text', readonly: true, rows: 8, spellcheck: 'false', 'aria-label': strings.shell.actions.copyLabel });
    box.value = text;
    const more = h(doc, 'details', { class: 'copy-fallback' }, h(doc, 'summary', { text: strings.shell.actions.copyShow }), box);
    on(more, 'toggle', () => { if (more.open) { box.focus(); box.select(); } });
    fill(area, h(doc, 'p', { class: 'note', text: strings.shell.actions.copyFallback }), more);
    more.querySelector('summary').focus();
    setMessage(strings.shell.actions.copyFallback, 'info');
  }

  // ---- Navigation ----------------------------------------------------------------------------

  function activatePanel() {
    if (!connected() || state.caps.status !== 'ok') return;
    panels[state.tab]?.activate?.();
  }

  function selectTab(name, { focus = false, focusId = null } = {}) {
    if (state.disposed || !TABS.includes(name)) return;
    for (const b of doc.querySelectorAll('[data-tab]')) {
      const active = b.dataset.tab === name;
      b.setAttribute('aria-selected', String(active));
      b.tabIndex = active ? 0 : -1;
      el(`view-${b.dataset.tab}`).hidden = !active;
      if (active && focus) b.focus();
    }
    state.tab = name;
    activatePanel();
    if (focusId) el(focusId)?.focus();
  }

  function wireUi() {
    const tabs = [...doc.querySelectorAll('[data-tab]')];
    for (const b of tabs) on(b, 'click', () => selectTab(b.dataset.tab));
    // Tabs pattern with automatic activation: Left/Right (tab bar) or Up/Down
    // (sidebar) move between sections; Home and End jump to the ends.
    on(el('tabs'), 'keydown', event => {
      const i = tabs.findIndex(b => b.dataset.tab === state.tab);
      const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectTab(tabs[(next + tabs.length) % tabs.length].dataset.tab, { focus: true });
    });
    on(el('refresh'), 'click', () => runCycle(el('project').value));
    on(el('project'), 'change', () => { state.userProject = true; runCycle(el('project').value); });
    on(el('expand'), 'click', requestExpand);
    on(el('auto-refresh'), 'change', () => {
      auto.setEnabled(el('auto-refresh').checked);
      if (el('auto-refresh').checked) scheduleTaskPoll(); else taskPoll.stop();
      renderAutoStatus();
    });
    on(doc, 'visibilitychange', () => {
      if (state.disposed) return;
      if (visible()) { auto.arm(); scheduleTaskPoll(); } else { auto.stop(); taskPoll.stop(); }
      renderAutoStatus();
    });
    if (doc.defaultView) on(doc.defaultView, 'resize', updateLayout);
    on(el('sessions'), 'click', event => {
      const target = event.target.closest?.('[data-action=open-task]');
      if (!target) return;
      selectTab('tasks');
      panels.tasks.open(target.dataset.handle, { focus: true });
    });
  }

  function abortInflight() {
    state.inflight?.controller.abort();
    state.inflight = null;
    state.generation += 1;
  }

  /**
   * Size reporting to the host (S3-04). Replaces the SDK helper so that the
   * disposer also cancels an already queued animation frame, and every frame
   * checks the lifecycle before touching the DOM or the connection.
   */
  function startSizeReporting() {
    const RO = globalThis.ResizeObserver;
    const raf = globalThis.requestAnimationFrame;
    const caf = globalThis.cancelAnimationFrame;
    if (typeof RO !== 'function' || typeof raf !== 'function') return null;
    let frame = 0;
    let last = { width: -1, height: -1 };
    const measure = () => {
      frame = 0;
      if (state.disposed || state.connection !== 'connected') return;
      const root = doc.documentElement;
      const previous = root.style.height;
      root.style.height = 'max-content';
      const height = Math.ceil(root.getBoundingClientRect().height);
      root.style.height = previous;
      const width = Math.ceil(doc.defaultView?.innerWidth ?? 0);
      if (width === last.width && height === last.height) return;
      last = { width, height };
      app.sendSizeChanged({ width, height }).catch(() => {});
    };
    const schedule = () => { if (!frame && !state.disposed) frame = raf(measure); };
    const observer = new RO(schedule);
    observer.observe(doc.documentElement);
    observer.observe(doc.body);
    schedule();
    return () => {
      observer.disconnect();
      if (frame && typeof caf === 'function') caf(frame);
      frame = 0;
    };
  }

  /** Releases runtime resources shared by teardown and disconnection. */
  function releaseRuntime() {
    abortInflight();
    state.detail?.controller?.abort();
    state.detailGeneration += 1;
    auto.stop();
    taskPoll.stop();
    state.actions?.abort();
    state.actions = null;
    for (const r of Object.values(resources)) r.abort();
    for (const p of Object.values(panels)) p.dispose?.();
    dialog.dispose();
    state.displayRequest?.abort();
    state.displayRequest = null;
    if (state.graceTimer !== null) { timers.clearTimeout(state.graceTimer); state.graceTimer = null; }
    if (state.stopResize) { state.stopResize(); state.stopResize = null; }
    state.host = { phase: 'closed', project: null };
  }

  /** Releases every resource. Idempotent; later events are ignored. */
  function dispose() {
    if (state.disposed) return;
    releaseRuntime();
    listeners.abort();
    for (const id of ['project', 'refresh', 'expand', 'auto-refresh']) el(id).disabled = true;
    state.disposed = true;
  }

  function wireApp() {
    app.ontoolinput = onToolInput;
    app.ontoolresult = onToolResult;
    app.ontoolcancelled = onToolCancelled;
    app.onhostcontextchanged = applyHostContext;
    app.onteardown = async () => { dispose(); return {}; };
    app.onclose = () => {
      if (state.disposed) return;
      releaseRuntime();
      setConnection('disconnected');
      for (const name of ['info', 'projects', 'settings', 'integrations']) resources[name].reset();
      state.caps = { status: 'idle', tools: new Set() };
      invalidate(strings.status.noSuccessfulQuery, 'disconnected');
      renderAll();
      renderFooter();
      setMessage(strings.connection.closed, 'error');
    };
  }

  async function start(transport) {
    fillStaticText();
    wireUi();
    updateLayout();
    setConnection('connecting');
    if (!embedded && !transport) {
      setConnection('disconnected');
      setAgents('disconnected');
      renderAll();
      setMessage(strings.connection.standalone, 'error');
      return;
    }
    wireApp();
    setMessage(strings.status.waiting);
    try {
      await app.connect(transport);
    } catch {
      if (state.disposed || state.connection === 'disconnected') return;
      setConnection('error');
      setAgents('disconnected');
      setMessage(strings.connection.failed, 'error');
      return;
    }
    // The host may close or tear down the view while the handshake completes
    // (S3-04); onclose/onteardown have then already released everything.
    if (state.disposed || state.connection === 'disconnected') return;
    setConnection('connected');
    applyHostContext(app.getHostContext());
    state.stopResize = startSizeReporting();
    state.graceTimer = timers.setTimeout(() => {
      state.graceTimer = null;
      if (!state.disposed && state.connection === 'connected' && !state.data && state.inflight === null && state.owner === 'host' && state.host.phase === 'initial') {
        setMessage(strings.status.noInitialData);
      }
    }, initialDataGraceMs);
    // A host result accepted during the handshake could not start its agents
    // read yet (cycles need a connection); start it now.
    if (state.owner === 'host' && state.data && state.inflight === null && state.agents.status === 'idle') runCycle(state.data.project, { origin: 'follow-up' });
    auto.arm();
    bootstrap();
  }

  return {
    app,
    start,
    state,
    auto,
    taskPoll,
    dispose,
    refresh: () => runCycle(el('project').value),
    selectProject: p => { ensureProjectOption(p); return runCycle(p); },
    selectTab,
    openAgent: (handle, opts) => requestDetail(handle, opts)
  };
}
