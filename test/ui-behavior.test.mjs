// Behavioral UI tests: the real view controller driven through a simulated
// MCP Apps host (official AppBridge) connected to the real MCP server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings } from '../i18n/en.mjs';
import { deferred, fakeTimers, manualFrames, snapshotFor, startHost, tick, waitFor } from './ui-host.mjs';

const failing = () => { const e = new Error('Claude Code did not return valid JSON.'); return e; };

test('F05: a failed refresh clears data, timestamp and server version', async () => {
  const h = await startHost({ collect: async p => { if (p === 'airlock') throw failing(); return snapshotFor(p, { sessions: [{ label: 'Session 1', kind: 'interactive', status: 'idle' }] }); } });
  try {
    await h.view.selectProject('woodland');
    assert.match(h.text('stamp'), /^Last query:/);
    assert.equal(h.text('server-version'), `Server v${h.view.state.serverVersion}`);
    assert.equal(h.text('total'), '1');
    await h.view.selectProject('airlock');
    assert.equal(h.text('stamp'), strings.status.noSuccessfulQuery);
    assert.equal(h.text('server-version'), '');
    assert.equal(h.text('total'), strings.metrics.empty);
    assert.equal(h.text('report'), strings.reports.empty);
    assert.equal(h.view.state.data, null);
    assert.equal(h.view.state.serverVersion, null);
    assert.equal(h.$('message').dataset.level, 'error');
    assert.equal(h.$('project').value, 'airlock');
  } finally { await h.close(); }
});

test('F05: switching projects never shows the previous project metadata while loading', async () => {
  const pending = deferred();
  const h = await startHost({ collect: async p => (p === 'airlock' ? pending.promise : snapshotFor(p)) });
  try {
    await h.view.selectProject('woodland');
    const switching = h.view.selectProject('airlock');
    await tick();
    assert.equal(h.text('stamp'), strings.status.neverQueried);
    assert.equal(h.text('server-version'), '');
    assert.equal(h.text('total'), strings.metrics.empty);
    assert.equal(h.text('refresh'), strings.controls.refreshing);
    pending.resolve(snapshotFor('airlock'));
    await switching;
    assert.match(h.text('stamp'), /^Last query:/);
    assert.equal(h.view.state.data.project, 'airlock');
  } finally { await h.close(); }
});

test('F06: a delayed host result is discarded after the user takes over', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'woodland' } });
    await waitFor(() => h.$('project').value === 'woodland');
    await h.view.selectProject('airlock');
    assert.equal(h.view.state.data.project, 'airlock');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await tick(40);
    assert.equal(h.$('project').value, 'airlock', 'user selection is not replaced');
    assert.equal(h.view.state.data.project, 'airlock');
  } finally { await h.close(); }
});

test('F06: new host input invalidates earlier host data; an error result leaves nothing stale', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'woodland' } });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland', { sessions: [{ label: 'Session 1', kind: 'interactive', status: 'idle' }] }) });
    await waitFor(() => h.view.state.data?.project === 'woodland', { message: 'woodland render' });
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await waitFor(() => h.$('project').value === 'airlock', { message: 'airlock input' });
    assert.equal(h.view.state.data, null);
    assert.equal(h.text('total'), strings.metrics.empty);
    await h.bridge.sendToolResult({ isError: true, content: [{ type: 'text', text: 'Claude Code did not return valid JSON.' }] });
    await waitFor(() => h.$('message').dataset.level === 'error', { message: 'error message' });
    assert.equal(h.view.state.data, null);
    assert.equal(h.text('total'), strings.metrics.empty);
    assert.equal(h.text('server-version'), '');
    assert.doesNotMatch(h.text('report'), /Woodland/);
  } finally { await h.close(); }
});

test('F06: a host result for a different project than its input is rejected', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await waitFor(() => h.text('message') === strings.status.mismatchedResult, { message: 'mismatch message' });
    assert.equal(h.view.state.data, null);
    assert.equal(h.$('project').value, 'airlock');
  } finally { await h.close(); }
});

test('F06: a host call without a project, before the registry is read, shows the server default', async () => {
  const gate = deferred();
  const h = await startHost({ collect: async p => snapshotFor(p), interceptTool: async (params, forward) => { if (params.name === 'workspace_info') await gate.promise; return forward(); } });
  try {
    await h.bridge.sendToolInput({ arguments: {} });
    await waitFor(() => h.view.state.host.phase === 'awaiting', { message: 'host input' });
    assert.equal(h.view.state.host.project, null, 'no default is known yet');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('airlock') });
    await waitFor(() => h.view.state.data?.project === 'airlock', { message: 'server default rendered' });
    assert.equal(h.$('project').value, 'airlock');
    assert.notEqual(h.text('message'), strings.status.mismatchedResult);
  } finally { gate.resolve(); await h.close(); }
});

test('F06: a superseded user request is aborted and its late result discarded', async () => {
  const slow = deferred();
  const h = await startHost({ collect: async p => (p === 'woodland' ? slow.promise : snapshotFor(p)) });
  try {
    const first = h.view.selectProject('woodland');
    await waitFor(() => h.calls.length === 1);
    await h.view.selectProject('airlock');
    slow.resolve(snapshotFor('woodland'));
    await first;
    await tick(40);
    assert.equal(h.view.state.data.project, 'airlock');
    assert.equal(h.$('project').value, 'airlock');
    assert.equal(h.view.state.inflight, null);
  } finally { await h.close(); }
});

test('F06: a user result for another project than requested is rejected', async () => {
  const h = await startHost({ collect: async () => snapshotFor('smithy') });
  try {
    await h.view.selectProject('airlock');
    assert.equal(h.text('message'), strings.status.mismatchedResult);
    assert.equal(h.view.state.data, null);
  } finally { await h.close(); }
});

test('F06/F11: invalid payloads are rejected before any DOM change', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    const bad = [
      { ...snapshotFor('woodland'), sessions: [{ label: 'S', kind: 'interactive', status: 'bogus' }] },
      { ...snapshotFor('woodland'), path: '/Users/private' },
      { ...snapshotFor('woodland'), observedAt: 'yesterday' },
      { ...snapshotFor('woodland'), project: '../x' }
    ];
    for (const payload of bad) {
      await h.bridge.sendToolInput({ arguments: { project: 'woodland' } });
      await h.bridge.sendToolResult({ content: [], structuredContent: payload });
      await waitFor(() => h.text('message') === strings.status.unrecognized, { message: 'rejection' });
      assert.equal(h.view.state.data, null);
      assert.equal(h.text('total'), strings.metrics.empty);
      assert.doesNotMatch(h.window.document.body.textContent, /\/Users\/private/);
      h.$('message').textContent = '';
    }
  } finally { await h.close(); }
});

// ---- Block C: lifecycle, host integration and hardening (F10, F12, F13, F03, F17) ----

test('F10 handshake: ui/initialize negotiates app info and capabilities, then controls enable', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    assert.deepEqual(h.bridge.getAppCapabilities().availableDisplayModes, ['inline', 'fullscreen']);
    assert.equal(h.text('connection'), strings.connection.connected);
    assert.equal(h.$('connection').dataset.state, 'connected');
    assert.equal(h.$('refresh').disabled, false);
    assert.equal(h.$('project').disabled, false);
    assert.equal(h.text('message'), strings.status.waiting);
  } finally { await h.close(); }
});

test('F10 refresh through the DOM: busy state, live result, and refresh re-reads every time', async () => {
  const gate = deferred();
  let n = 0;
  const h = await startHost({ collect: async p => { n += 1; if (n === 1) await gate.promise; return snapshotFor(p, { sessions: Array.from({ length: n }, (_, i) => ({ label: `Session ${i + 1}`, kind: 'background', status: 'running' })) }); } });
  try {
    h.$('refresh').dispatchEvent(new h.window.Event('click'));
    await waitFor(() => h.calls.length === 1);
    assert.equal(h.$('refresh').disabled, true);
    assert.equal(h.$('refresh').getAttribute('aria-busy'), 'true');
    assert.equal(h.text('message'), strings.status.querying);
    gate.resolve();
    await waitFor(() => h.view.state.data?.sessions.length === 1, { message: 'first result' });
    assert.equal(h.$('refresh').disabled, false);
    h.$('refresh').dispatchEvent(new h.window.Event('click'));
    await waitFor(() => h.view.state.data?.sessions.length === 2, { message: 'second result' });
    assert.equal(h.calls.length, 2);
    assert.equal(h.text('total'), '2');
  } finally { await h.close(); }
});

test('F03: unknown server error text is never displayed; known dictionary messages are', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolResult({ isError: true, content: [{ type: 'text', text: 'ENOENT /Users/private/.local/bin/claude' }] });
    await waitFor(() => h.$('message').dataset.level === 'error');
    assert.equal(h.text('message'), strings.status.serverError);
    assert.doesNotMatch(h.window.document.body.textContent, /\/Users\/private/);
    assert.equal(h.$('connection').getAttribute('title'), null);
  } finally { await h.close(); }
  const h2 = await startHost({ collect: async () => { throw new Error('/Users/private/secret'); } });
  try {
    await h2.view.selectProject('smithy');
    assert.equal(h2.text('message'), strings.errors.internal);
    assert.doesNotMatch(h2.window.document.body.textContent, /\/Users\/private/);
  } finally { await h2.close(); }
});

test('F10 cancellation: host tool-cancelled clears the waiting state', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await h.bridge.sendToolCancelled({ reason: 'user' });
    await waitFor(() => h.text('message') === strings.status.cancelled, { message: 'cancelled message' });
    assert.equal(h.view.state.data, null);
    assert.equal(h.view.state.host.phase, 'closed');
  } finally { await h.close(); }
});

test('F17 end to end: a superseded view request aborts the server-side collection', async () => {
  const h = await startHost({ collect: (p, opts) => (p === 'woodland' ? new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) : snapshotFor(p)) });
  try {
    const first = h.view.selectProject('woodland');
    await waitFor(() => h.calls.length === 1);
    const signal = h.calls[0].opts.signal;
    assert.equal(signal.aborted, false);
    await h.view.selectProject('airlock');
    await waitFor(() => signal.aborted, { message: 'server-side abort' });
    await first;
    assert.equal(h.view.state.data.project, 'airlock');
  } finally { await h.close(); }
});

test('F12 teardown: pending work aborted, timers cleared, size observer stopped, later events ignored', async () => {
  const timers = fakeTimers();
  const h = await startHost({ timers, collect: (p, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  try {
    assert.deepEqual(timers.delays().sort((a, b) => a - b), [2500, 10000], 'initial-data grace timer and automatic refresh timer scheduled');
    assert.equal(h.resizeObservers.length, 1);
    assert.equal(h.resizeObservers[0].disconnected, false);
    const pending = h.view.selectProject('airlock');
    await waitFor(() => h.calls.length === 1);
    const result = await h.bridge.teardownResource({});
    assert.deepEqual(result, {});
    await pending;
    assert.equal(h.view.state.disposed, true);
    assert.equal(h.view.state.inflight, null);
    assert.equal(timers.active.size, 0, 'grace and automatic refresh timers cleared');
    assert.equal(h.resizeObservers[0].disconnected, true, 'resize observer disconnected');
    await waitFor(() => h.calls[0].opts.signal.aborted, { message: 'request aborted on teardown' });
    const before = h.window.document.body.innerHTML;
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('airlock') });
    await tick(40);
    assert.equal(h.window.document.body.innerHTML, before, 'no DOM change after teardown');
    assert.equal(h.$('refresh').disabled, true);
  } finally { await h.close(); }
});

test('F10 initial-data grace message fires only when nothing arrived', async () => {
  const timers = fakeTimers();
  const h = await startHost({ timers, collect: async p => snapshotFor(p) });
  try {
    timers.fireAll();
    assert.equal(h.text('message'), strings.status.noInitialData);
  } finally { await h.close(); }
});

test('F10 disconnected state: closing the host connection disables controls and clears data', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.view.selectProject('woodland');
    assert.ok(h.view.state.data);
    await h.bridge.close();
    await waitFor(() => h.$('connection').dataset.state === 'disconnected', { message: 'disconnected badge' });
    assert.equal(h.text('connection'), strings.connection.disconnected);
    assert.equal(h.text('message'), strings.connection.closed);
    assert.equal(h.$('refresh').disabled, true);
    assert.equal(h.$('project').disabled, true);
    assert.equal(h.view.state.data, null);
    assert.equal(h.text('server-version'), '');
  } finally { await h.close(); }
});

test('F13 host context: theme, style variables, fonts and display mode are applied', async () => {
  const h = await startHost({
    collect: async p => snapshotFor(p),
    hostContext: {
      theme: 'dark',
      availableDisplayModes: ['inline', 'fullscreen'],
      styles: { variables: { '--color-background-primary': 'rgb(1, 2, 3)', '--font-sans': 'Host Sans' }, css: { fonts: '@font-face{font-family:"Host Sans";src:local("Helvetica")}' } }
    }
  });
  try {
    const root = h.window.document.documentElement;
    assert.equal(root.getAttribute('data-theme'), 'dark');
    assert.equal(root.style.getPropertyValue('--color-background-primary'), 'rgb(1, 2, 3)');
    assert.equal(root.style.getPropertyValue('--font-sans'), 'Host Sans');
    assert.ok(h.window.document.getElementById('__mcp-host-fonts'));
    assert.equal(h.$('expand').hidden, false);
    let requested;
    h.bridge.onrequestdisplaymode = async params => { requested = params.mode; return { mode: 'fullscreen' }; };
    h.$('expand').dispatchEvent(new h.window.Event('click'));
    await waitFor(() => h.$('expand').hidden === true, { message: 'expand hidden in fullscreen' });
    assert.equal(requested, 'fullscreen');
    await h.bridge.sendHostContextChange({ theme: 'light', styles: { variables: { '--color-background-primary': 'rgb(9, 9, 9)' } } });
    await waitFor(() => root.getAttribute('data-theme') === 'light', { message: 'theme change' });
    assert.equal(root.style.getPropertyValue('--color-background-primary'), 'rgb(9, 9, 9)');
  } finally { await h.close(); }
});

test('F10 production bundle boots and reports standalone mode outside a host', async () => {
  const { readFile } = await import('node:fs/promises');
  const { JSDOM, VirtualConsole } = await import('jsdom');
  const html = await readFile(new URL('../dist/monitor.html', import.meta.url), 'utf8');
  const logs = [];
  const virtualConsole = new VirtualConsole();
  for (const m of ['log', 'debug', 'info', 'warn', 'error']) virtualConsole.on(m, (...a) => logs.push([m, ...a]));
  virtualConsole.on('jsdomError', e => logs.push(['jsdomError', e.message]));
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole });
  try {
    await waitFor(() => dom.window.document.getElementById('message').textContent === strings.connection.standalone, { message: 'standalone message' });
    assert.equal(dom.window.document.getElementById('connection').dataset.state, 'disconnected');
    assert.equal(dom.window.document.getElementById('refresh').textContent, strings.controls.refresh);
    assert.deepEqual(logs, [], 'no console output and no script errors');
  } finally { dom.window.close(); }
});

test('F15: project options come from the contract and states render through dictionary labels', async () => {
  const { PROJECTS } = await import('../shared/contract.mjs');
  const h = await startHost({ collect: async p => snapshotFor(p, { sessions: [{ label: 'Session 1', kind: 'background', status: 'waiting_for_input' }] }) });
  try {
    const options = [...h.$('project').options].map(o => [o.value, o.textContent]);
    assert.deepEqual(options, PROJECTS.map(p => [p.id, p.label]));
    assert.equal(h.window.document.title, strings.app.name);
    await h.view.selectProject('airlock');
    const status = h.window.document.querySelector('#sessions .status');
    assert.equal(status.textContent, strings.sessionState.waiting_for_input);
    assert.equal(status.dataset.state, 'waiting_for_input');
    assert.match(h.text('report'), /Session 1 · background · Waiting for input/);
  } finally { await h.close(); }
});

// ---- Block F: explicit host-request state and lifecycle (S2-07, S2-08) ----

test('S2-07: a late host result after tool-cancelled is ignored', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await h.bridge.sendToolCancelled({ reason: 'user' });
    await waitFor(() => h.text('message') === strings.status.cancelled);
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('airlock') });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await tick(40);
    assert.equal(h.view.state.data, null);
    assert.equal(h.text('message'), strings.status.cancelled);
    assert.equal(h.$('project').value, 'airlock');
  } finally { await h.close(); }
});

test('S2-07: only one result is accepted per tool-input; extra results are ignored', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('airlock', { sessions: [{ label: 'Session 1', kind: 'interactive', status: 'idle' }] }) });
    await waitFor(() => h.view.state.data?.project === 'airlock');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await h.bridge.sendToolResult({ isError: true, content: [{ type: 'text', text: 'Internal server error.' }] });
    await tick(40);
    assert.equal(h.view.state.data.project, 'airlock');
    assert.equal(h.$('project').value, 'airlock');
    assert.equal(h.text('total'), '1');
    // A new tool-input opens a new request.
    await h.bridge.sendToolInput({ arguments: { project: 'smithy' } });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('smithy') });
    await waitFor(() => h.view.state.data?.project === 'smithy');
  } finally { await h.close(); }
});

test('S2-07: a single unsolicited initial result is accepted, a second one is not', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p) });
  try {
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('smithy') });
    await waitFor(() => h.view.state.data?.project === 'smithy');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await tick(40);
    assert.equal(h.view.state.data.project, 'smithy');
  } finally { await h.close(); }
});

test('S2-08: a display-mode response after teardown does not touch the DOM', async () => {
  const h = await startHost({ collect: async p => snapshotFor(p), hostContext: { availableDisplayModes: ['inline', 'fullscreen'] } });
  try {
    let reject;
    let seenSignal;
    h.bridge.onrequestdisplaymode = (params, extra) => { seenSignal = extra?.signal; return new Promise((_, r) => { reject = r; }); };
    h.$('expand').dispatchEvent(new h.window.Event('click'));
    await waitFor(() => typeof reject === 'function');
    const messageBefore = h.text('message');
    const levelBefore = h.$('message').dataset.level;
    await h.bridge.teardownResource({});
    const before = h.window.document.body.innerHTML;
    reject(new Error('late'));
    await tick(40);
    assert.equal(h.window.document.body.innerHTML, before);
    assert.equal(h.text('message'), messageBefore, 'neither the abort nor the late response changed the message');
    assert.equal(h.$('message').dataset.level, levelBefore);
    assert.equal(h.view.state.displayRequest, null);
    if (seenSignal) await waitFor(() => seenSignal.aborted, { message: 'display request cancelled' });
    // UI listeners were removed: clicks after teardown start nothing.
    const calls = h.calls.length;
    h.$('refresh').disabled = false;
    h.$('refresh').dispatchEvent(new h.window.Event('click'));
    await tick(20);
    assert.equal(h.calls.length, calls);
  } finally { await h.close(); }
});

test('S2-08: host disconnection releases the resize observer, timers and pending requests', async () => {
  const timers = fakeTimers();
  const h = await startHost({ timers, collect: (p, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  try {
    const pending = h.view.selectProject('airlock');
    await waitFor(() => h.calls.length === 1);
    await h.bridge.close();
    await waitFor(() => h.$('connection').dataset.state === 'disconnected');
    await pending;
    assert.equal(h.resizeObservers[0].disconnected, true);
    assert.equal(timers.active.size, 0);
    assert.equal(h.view.state.inflight, null);
  } finally { await h.close().catch(() => {}); }
});

// ---- Release closure: S3-04 view lifecycle ----

test('S3-04: a host that closes during initialization never leaves the view connected', async () => {
  const timers = fakeTimers();
  const unhandled = [];
  const onUnhandled = e => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const h = await startHost({ timers, collect: async p => snapshotFor(p), onInitialized: bridge => { bridge.close(); } });
  try {
    await tick(50);
    assert.equal(h.view.state.connection, 'disconnected');
    assert.equal(h.$('connection').dataset.state, 'disconnected');
    assert.equal(h.$('refresh').disabled, true);
    assert.equal(h.$('project').disabled, true);
    assert.equal(h.view.state.stopResize, null, 'no size reporting started');
    assert.equal(h.resizeObservers.filter(o => !o.disconnected).length, 0, 'no active observer');
    assert.equal(timers.active.size, 0, 'no grace timer');
    assert.deepEqual(unhandled, [], 'no unhandled rejection');
  } finally { process.off('unhandledRejection', onUnhandled); await h.close().catch(() => {}); }
});

test('S3-04: a resize frame queued before teardown is cancelled, and a late frame does nothing', async () => {
  const frames = manualFrames();
  const h = await startHost({ frames, collect: async p => snapshotFor(p) });
  try {
    frames.flush();
    await waitFor(() => h.sizes.length === 1, { message: 'initial size report' });
    h.window.document.body.append(h.window.document.createElement('div'));
    h.resizeObservers[0].trigger(); // the observer queues a measurement frame
    assert.equal(frames.queue.size, 1);
    const [queued] = frames.queue.values();
    const mutations = [];
    const mo = new h.window.MutationObserver(list => mutations.push(...list));
    mo.observe(h.window.document.documentElement, { attributes: true, attributeFilter: ['style'] });
    await h.bridge.teardownResource({});
    assert.equal(frames.queue.size, 0, 'queued frame cancelled on teardown');
    assert.equal(h.resizeObservers[0].disconnected, true);
    queued(0); // a frame that slipped through anyway
    frames.flush();
    await tick(30);
    mo.disconnect();
    assert.equal(mutations.length, 0, 'no style mutation after disposal');
    assert.equal(h.sizes.length, 1, 'no size report after disposal');
  } finally { await h.close(); }
});
