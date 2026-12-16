// Simulated MCP Apps host for behavioral UI tests.
//
//   view (ui/view.mjs, real App class) ⇄ InMemoryTransport ⇄ AppBridge (official
//   host SDK) ⇄ Client ⇄ InMemoryTransport ⇄ McpServer (server.mjs)
//
// The DOM comes from jsdom loaded with the real ui/monitor.html template.
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { createServer } from '../server.mjs';

const template = (await readFile(new URL('../ui/monitor.html', import.meta.url), 'utf8')).replace('<!--APP_SCRIPT-->', '');
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

export const VERSION = pkg.version;

export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function snapshotFor(project, { sessions = [], version = VERSION, observedAt = new Date().toISOString() } = {}) {
  const labels = { woodland: 'Woodland', airlock: 'Airlock Lab', smithy: 'Smithy' };
  return {
    project,
    projectLabel: labels[project] ?? project,
    observedAt,
    sessions,
    knowledge: { graph: true, report: false, viewer: null },
    app: { name: 'agent-workspace', version }
  };
}

/** Polls until `predicate()` is truthy or the deadline passes. */
export async function waitFor(predicate, { timeout = 2000, message = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${message}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

export const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

/** Manually driven animation frames, to observe queued callbacks. */
export function manualFrames() {
  const queue = new Map();
  let next = 1;
  return {
    queue,
    requestAnimationFrame(fn) { const id = next++; queue.set(id, fn); return id; },
    cancelAnimationFrame(id) { queue.delete(id); },
    flush() { for (const [id, fn] of [...queue]) { queue.delete(id); fn(0); } }
  };
}

/**
 * Agent tool data as returned by the engine reader (the server adds `app` and
 * `projectLabel`): an honest "no-data" answer, used whenever a test does not
 * inject its own agent data. The real event store is never read in tests.
 */
export function noAgentData(project, { windowHours = 24, observedAt = new Date().toISOString() } = {}) {
  return {
    project, windowHours, observedAt,
    engine: { state: 'no-data', liveness: 'unavailable', malformedRecords: 0, truncated: false },
    counts: { sessions: 0, agents: 0, running: 0, verifiedEdges: 0, membershipOnly: 0, unknownParents: 0, inferredStates: 0 },
    sessions: [], sessionsTruncated: false, activity: [], activityTruncated: false
  };
}

export function noAgentDetail(project, { observedAt = new Date().toISOString() } = {}) {
  return { project, observedAt, found: false, session: null, agent: null, children: [], timeline: [], timelineTruncated: false };
}

/**
 * Starts a host + view pair.
 * - `collect(project, opts)` replaces the CLI-backed collector.
 * - `agents(project, opts)` and `detail(project, handle, opts)` replace the
 *   agent event reader (defaults: no data); calls are recorded in
 *   `agentCalls` and `detailCalls`.
 * - `modules` are domain tool modules (tools/kit.mjs definitions) registered
 *   on the real server, normally contract-valid fakes from test/ui-fixtures.
 *   Default: none, so the v1.0 panels report their capability as unavailable
 *   whatever tools/index.mjs registers in production.
 * - `registry` replaces the project registry of the core tools.
 * - `interceptTool(params, forward)` sees every tools/call the view sends
 *   through the host and may return its own CallToolResult (bypassing the
 *   server's validation) or `forward()` it. Every call is recorded in
 *   `toolCalls` as { name, arguments }.
 * - `hostCapabilities` are added to the simulated host's capabilities (for
 *   example { downloadFile: {} }); download requests are recorded in
 *   `downloads` and answered with `onDownload` (default: accepted).
 * - `width` sets the panel width (window.innerWidth) before the view starts;
 *   `clipboard` installs navigator.clipboard (writes are recorded).
 * - `view` options are passed to createMonitorView (for example timers).
 */
export async function startHost({
  collect = async p => snapshotFor(p), agents, detail, interceptTool, hostContext = {}, timers, frames, onInitialized, view: viewOptions = {},
  modules = [], registry, hostCapabilities = {}, onDownload, width, clipboard
} = {}) {
  const dom = new JSDOM(template, { pretendToBeVisual: true });
  const { window } = dom;
  if (width !== undefined) Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  const clipboardWrites = [];
  if (clipboard) {
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { async writeText(text) { if (clipboard === 'deny') throw new Error('denied'); clipboardWrites.push(text); } } });
  }
  const previous = { window: globalThis.window, document: globalThis.document, ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.requestAnimationFrame = frames ? frames.requestAnimationFrame : window.requestAnimationFrame.bind(window);
  globalThis.cancelAnimationFrame = frames ? frames.cancelAnimationFrame : window.cancelAnimationFrame.bind(window);
  const resizeObservers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.observed = 0; this.disconnected = false; resizeObservers.push(this); }
    observe() { this.observed += 1; }
    disconnect() { this.disconnected = true; }
    trigger() { this.callback([], this); }
  };

  const calls = [];
  const agentCalls = [];
  const detailCalls = [];
  const agentReader = {
    async agents(project, opts) { agentCalls.push({ project, opts }); return agents ? agents(project, opts) : noAgentData(project, opts); },
    async detail(project, handle, opts) { detailCalls.push({ project, handle, opts }); return detail ? detail(project, handle, opts) : noAgentDetail(project); }
  };
  const server = createServer({
    collectFn: async (project, opts) => { calls.push({ project, opts }); return collect(project, opts); },
    readUi: async () => template,
    agentReader,
    toolModules: modules,
    ...(registry ? { registry } : {})
  });
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'simulated-host', version: '0.0.0' });
  await client.connect(clientT);
  // The bridge forwards view tool calls through client.request.
  const toolCalls = [];
  const request = client.request.bind(client);
  client.request = (req, ...rest) => {
    if (req?.method !== 'tools/call') return request(req, ...rest);
    toolCalls.push({ name: req.params?.name, arguments: req.params?.arguments });
    return interceptTool ? interceptTool(req.params, () => request(req, ...rest)) : request(req, ...rest);
  };

  const bridge = new AppBridge(client, { name: 'simulated-host', version: '0.0.0' }, { serverTools: {}, ...hostCapabilities }, {
    hostContext: { theme: 'light', displayMode: 'inline', availableDisplayModes: ['inline'], ...hostContext }
  });
  const downloads = [];
  bridge.ondownloadfile = async params => { downloads.push(params); return onDownload ? onDownload(params) : {}; };
  const initialized = deferred();
  const sizes = [];
  bridge.onsizechange = params => sizes.push(params);
  bridge.oninitialized = () => { initialized.resolve(); onInitialized?.(bridge); };
  const [hostT, appT] = InMemoryTransport.createLinkedPair();
  await bridge.connect(hostT);

  const { createMonitorView } = await import('../ui/view.mjs');
  const view = createMonitorView({ doc: window.document, version: VERSION, embedded: true, ...(timers ? { timers } : {}), ...viewOptions });
  const started = view.start(appT);
  await initialized.promise;
  await started;

  const $ = id => window.document.getElementById(id);
  const text = id => $(id).textContent;
  const close = async () => {
    try { await bridge.close(); } catch {}
    try { await client.close(); } catch {}
    Object.assign(globalThis, previous);
    window.close();
  };
  /** Simulates the panel becoming hidden or visible (document.visibilityState). */
  const setVisibility = value => {
    Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => value });
    window.document.dispatchEvent(new window.Event('visibilitychange'));
  };
  const click = node => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const key = (node, k, opts = {}) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }));
  const change = (node, value) => { node.value = value; node.dispatchEvent(new window.Event(node.tagName === 'INPUT' ? 'input' : 'change', { bubbles: true })); };
  /** Sets a form control's value and fires the event the view listens to. */
  const fillIn = (node, value) => {
    if (node.type === 'checkbox') { node.checked = value; node.dispatchEvent(new window.Event('change', { bubbles: true })); return; }
    node.value = value;
    node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const submit = form => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  /** Panel width (window.innerWidth) with the resize event a host iframe would get. */
  const setWidth = value => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value });
    window.dispatchEvent(new window.Event('resize'));
  };
  const named = name => toolCalls.filter(c => c.name === name);
  const dialog = {
    get open() { return !$('dialog-layer').hidden; },
    title: () => $('dialog-title').textContent,
    body: () => $('dialog-body').textContent,
    confirm: () => click($('dialog-confirm')),
    cancel: () => click($('dialog-cancel'))
  };
  /** Resolves once the capability read (workspace_info) settled. */
  const ready = () => waitFor(() => ['ok', 'error'].includes(view.state.caps.status), { message: 'capabilities' });
  return {
    bridge, client, server, view, window, $, text, calls, agentCalls, detailCalls, toolCalls, named, downloads, clipboardWrites, close, hostTransport: hostT,
    resizeObservers, sizes, setVisibility, setWidth, click, key, change, fillIn, submit, dialog, ready
  };
}

/** Manual timers so tests can observe scheduling and cancellation. */
export function fakeTimers() {
  const active = new Map();
  let next = 1;
  return {
    active,
    setTimeout(fn, ms) { const id = next++; active.set(id, { fn, ms }); return id; },
    clearTimeout(id) { active.delete(id); },
    fireAll() { for (const [id, { fn }] of [...active]) { active.delete(id); fn(); } },
    /** Delays of the pending timers, in scheduling order. */
    delays() { return [...active.values()].map(t => t.ms); },
    /** Fires the pending timers scheduled with delay `ms`. */
    fire(ms) { let n = 0; for (const [id, t] of [...active]) if (t.ms === ms) { active.delete(id); t.fn(); n += 1; } return n; }
  };
}
