import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { collect, WorkspaceError } from '../core.mjs';
import { AGENT_DETAIL_TOOL, AGENTS_TOOL, INFO_TOOL, MONITOR_TOOL, MONITOR_URI } from '../server.mjs';
import { TASK_TOOLS } from '../tools/tasks.mjs';
import { connect, fixture, home } from './helpers.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const withRunner = runner => project => collect(project, { home, runner });
const okRunner = async () => ({ stdout: JSON.stringify(fixture) });
const HTML = '<!doctype html><html lang="en"><body>test</body></html>';

test('server identifies itself with version and instructions', async () => {
  const { client, close } = await connect({ readUi: async () => HTML });
  try {
    assert.deepEqual(client.getServerVersion(), { name: pkg.name, title: 'Agent Workspace', version: pkg.version });
    assert.match(client.getInstructions(), /read-only/);
    assert.ok(client.getServerCapabilities().tools);
    assert.ok(client.getServerCapabilities().resources);
  } finally { await close(); }
});

test('tools are registered with MCP Apps metadata and read-only annotations', async () => {
  const { client, close } = await connect({ readUi: async () => HTML });
  try {
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name);
    for (const core of [AGENT_DETAIL_TOOL, AGENTS_TOOL, INFO_TOOL, MONITOR_TOOL]) assert.ok(names.includes(core), core);
    assert(names.every(n => /^workspace_[a-z_]+$/.test(n)), 'every tool is namespaced');
    const monitor = tools.find(t => t.name === MONITOR_TOOL);
    assert.equal(monitor._meta.ui.resourceUri, MONITOR_URI);
    assert.equal(monitor._meta['ui/resourceUri'], MONITOR_URI, 'legacy key kept for older hosts');
    assert.deepEqual(monitor.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.equal(monitor.inputSchema.properties.project.type, 'string', 'project ids are validated against the registry at runtime');
    assert.ok(monitor.inputSchema.properties.project.pattern);
    assert.equal(monitor.inputSchema.additionalProperties, false);
    assert.ok(monitor.outputSchema);
    const info = tools.find(t => t.name === INFO_TOOL);
    assert.equal(info.annotations.readOnlyHint, true);
    for (const tool of tools) assert.match(tool.description, /^[\x20-\x7E]+$/, 'descriptions are plain English ASCII');
    // v1.0 host acceptance: Claude Desktop lists tools by title, per connector.
    for (const tool of tools) assert.match(tool.title, /^Agent Workspace · /, `${tool.name} title is namespaced`);
    assert.match(monitor.description, /inline in this conversation/);
    assert.match(client.getInstructions(), /asks to open, show or see Agent Workspace[^.]*call workspace_monitor/);
  } finally { await close(); }
});

test('UI resource is registered with the MCP Apps MIME type and served', async () => {
  const { client, close } = await connect({ readUi: async () => HTML });
  try {
    const { resources } = await client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, MONITOR_URI);
    assert.equal(resources[0].mimeType, RESOURCE_MIME_TYPE);
    assert.equal(RESOURCE_MIME_TYPE, 'text/html;profile=mcp-app');
    const { contents } = await client.readResource({ uri: MONITOR_URI });
    assert.equal(contents[0].text, HTML);
    assert.equal(contents[0].mimeType, RESOURCE_MIME_TYPE);
    assert.deepEqual(contents[0]._meta, { ui: { prefersBorder: true } });
    await assert.rejects(client.readResource({ uri: 'ui://agent-workspace/other.html' }), /not found/i);
  } finally { await close(); }
});

test('missing UI bundle surfaces an English error instead of a crash', async () => {
  const { client, close } = await connect({ readUi: async () => { throw new WorkspaceError('errors.uiBundleMissing'); } });
  try {
    await assert.rejects(client.readResource({ uri: MONITOR_URI }), /npm run build/);
  } finally { await close(); }
});

test('workspace_monitor isolates projects and returns structured content', async () => {
  const { client, close } = await connect({ collectFn: withRunner(okRunner), readUi: async () => HTML });
  try {
    const wl = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.notEqual(wl.isError, true);
    assert.equal(wl.structuredContent.project, 'woodland');
    assert.equal(wl.structuredContent.sessions.length, 2);
    assert.equal(wl.structuredContent.app.version, pkg.version);
    assert.deepEqual(JSON.parse(wl.content[0].text), wl.structuredContent);
    const airlock = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'airlock' } });
    assert.equal(airlock.structuredContent.sessions.length, 1);
    assert.equal(airlock.structuredContent.sessions[0].status, 'running');
    const def = await client.callTool({ name: MONITOR_TOOL, arguments: {} });
    assert.equal(def.structuredContent.project, 'woodland', 'default project applies when omitted');
    assert(!JSON.stringify([wl, airlock, def]).includes('PRIVATE'));
    assert(!JSON.stringify([wl, airlock, def]).includes(home));
  } finally { await close(); }
});

test('empty project state is a valid, non-error result', async () => {
  const { client, close } = await connect({ collectFn: withRunner(async () => ({ stdout: '[]' })), readUi: async () => HTML });
  try {
    const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'smithy' } });
    assert.notEqual(r.isError, true);
    assert.deepEqual(r.structuredContent.sessions, []);
    assert.equal(r.structuredContent.projectLabel, 'Smithy');
  } finally { await close(); }
});

test('session refresh re-reads the CLI every time', async () => {
  let calls = 0;
  const runner = async () => { calls += 1; return { stdout: JSON.stringify(calls === 1 ? [] : fixture) }; };
  const { client, close } = await connect({ collectFn: withRunner(runner), readUi: async () => HTML });
  try {
    const first = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    const second = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.equal(calls, 2);
    assert.equal(first.structuredContent.sessions.length, 0);
    assert.equal(second.structuredContent.sessions.length, 2);
    assert(first.structuredContent.observedAt <= second.structuredContent.observedAt);
  } finally { await close(); }
});

test('invalid input is rejected before the CLI runs', async () => {
  let ran = false;
  const { client, close } = await connect({ collectFn: async () => { ran = true; }, readUi: async () => HTML });
  try {
    for (const args of [{ project: 'other' }, { project: '../x' }, { project: 1 }, { project: 'woodland', extra: true }, { PROJECT: 'woodland' }]) {
      const r = await client.callTool({ name: MONITOR_TOOL, arguments: args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.content[0].text, /validation|Invalid|Unrecognized|not allowed/);
    }
    assert.equal(ran, false);
    await assert.rejects(client.callTool({ name: 'unknown_tool', arguments: {} }), /Unknown tool\./);
  } finally { await close(); }
});

test('connection failures to Claude Code are reported without leaking details', async () => {
  const { client, close } = await connect({ collectFn: withRunner(async () => { throw new Error('ENOENT /Users/private/.local/bin/claude'); }), readUi: async () => HTML });
  try {
    const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Could not query Claude Code/);
    assert(!r.content[0].text.includes('/Users/private'));
    const bad = await (await connect({ collectFn: withRunner(async () => ({ stdout: '{not json' })), readUi: async () => HTML })).client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /valid JSON/);
  } finally { await close(); }
});

test('workspace_info exposes version, capabilities and UI metadata', async () => {
  const { client, close } = await connect({ readUi: async () => HTML });
  try {
    const r = await client.callTool({ name: INFO_TOOL, arguments: {} });
    const info = r.structuredContent;
    assert.equal(info.version, pkg.version);
    assert.equal(info.locale, 'en');
    assert.equal(info.capabilities.taskDelegation, true);
    assert.equal(info.capabilities.shellExecution, false);
    assert.deepEqual(info.projects.map(p => p.id), ['woodland', 'airlock', 'smithy', 'agent-workspace']);
    const listed = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual([...info.tools].sort(), listed, 'workspace_info lists exactly the registered tools');
    assert.deepEqual(info.ui, { resourceUri: MONITOR_URI, mimeType: RESOURCE_MIME_TYPE, extension: 'io.modelcontextprotocol/ui' });
    assert(!JSON.stringify(info).includes('/Users/'));
    const strict = await client.callTool({ name: INFO_TOOL, arguments: { x: 1 } });
    assert.equal(strict.isError, true);
  } finally { await close(); }
});

test('F11: output with undeclared fields fails closed and leaks nothing', async () => {
  const leaky = async p => ({ ...(await collect(p, { home, runner: okRunner })), path: '/Users/private/project' });
  const { client, close } = await connect({ collectFn: leaky, readUi: async () => HTML });
  try {
    const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'The server produced an invalid result and discarded it.');
    assert.equal(r.structuredContent, undefined);
    assert(!JSON.stringify(r).includes('/Users/private'));
  } finally { await close(); }
});

test('F11: invalid status tokens, timestamps and nested fields are rejected', async () => {
  const variants = [
    d => ({ ...d, sessions: [{ label: 'S', kind: 'interactive', status: 'ANY STATUS' }] }),
    d => ({ ...d, sessions: [{ label: 'S', kind: 'interactive', status: 'idle', pid: 99 }] }),
    d => ({ ...d, observedAt: 'not-a-date' }),
    d => ({ ...d, knowledge: { ...d.knowledge, contents: 'SECRET' } }),
    d => ({ ...d, app: { ...d.app, path: '/x' } })
  ];
  for (const mutate of variants) {
    const { client, close } = await connect({ collectFn: async p => mutate(await collect(p, { home, runner: okRunner })), readUi: async () => HTML });
    try {
      const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
      assert.equal(r.isError, true, mutate.toString());
      assert(!JSON.stringify(r).includes('SECRET'));
    } finally { await close(); }
  }
});

test('F11: text and structured content carry exactly the validated object', async () => {
  const { client, close } = await connect({ collectFn: withRunner(okRunner), readUi: async () => HTML });
  try {
    const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.deepEqual(Object.keys(r.structuredContent).sort(), ['app', 'knowledge', 'observedAt', 'project', 'projectLabel', 'sessions']);
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
    const tools = (await client.listTools()).tools;
    const out = tools.find(t => t.name === MONITOR_TOOL).outputSchema;
    assert.equal(out.additionalProperties, false);
    assert.equal(out.properties.sessions.items.additionalProperties, false);
    assert.ok(out.properties.sessions.items.properties.status.enum.includes('waiting_for_input'));
  } finally { await close(); }
});

test('F03: SDK-generated errors never echo caller-supplied names, URIs or values', async () => {
  const { client, close } = await connect({ collectFn: withRunner(okRunner), readUi: async () => HTML });
  try {
    const bad = await client.callTool({ name: MONITOR_TOOL, arguments: { '/Users/private/session-99': 1 } });
    assert.equal(bad.isError, true);
    assert.equal(bad.content[0].text, 'Invalid arguments. Use one of the configured project identifiers and no other fields.');
    const badValue = await client.callTool({ name: MONITOR_TOOL, arguments: { project: '/Users/private/x' } });
    assert.equal(badValue.isError, true);
    assert(!JSON.stringify(badValue).includes('/Users/private'));
    await assert.rejects(client.callTool({ name: '/Users/private/tool', arguments: {} }), e => e.message.includes('Unknown tool.') && !e.message.includes('/Users/private'));
    await assert.rejects(client.readResource({ uri: 'ui://agent-workspace/Users/private' }), e => /Resource not found\./.test(e.message) && !e.message.includes('private') && e.data === undefined);
  } finally { await close(); }
});

test('F03: unexpected handler errors are reported generically', async () => {
  const { client, close } = await connect({ collectFn: async () => { throw new TypeError('Cannot read /Users/private/.claude/state'); }, readUi: async () => { throw new Error('EACCES /Users/private/dist'); } });
  try {
    const r = await client.callTool({ name: MONITOR_TOOL, arguments: { project: 'woodland' } });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'Internal server error.');
    await assert.rejects(client.readResource({ uri: MONITOR_URI }), e => e.message.includes('Internal server error.') && !e.message.includes('/Users'));
  } finally { await close(); }
});

test('F17: client cancellation aborts the signal passed to the collector', async () => {
  let signal;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const collectFn = (project, opts) => {
    signal = opts.signal;
    markStarted();
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  };
  const { client, close } = await connect({ collectFn, readUi: async () => HTML });
  try {
    const controller = new AbortController();
    const call = client.callTool({ name: MONITOR_TOOL, arguments: { project: 'airlock' } }, { signal: controller.signal });
    await started;
    assert.equal(signal.aborted, false);
    controller.abort();
    await assert.rejects(call);
    const deadline = Date.now() + 2000;
    while (!signal.aborted && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    assert.equal(signal.aborted, true, 'server-side signal aborted by notifications/cancelled');
  } finally { await close(); }
});

test('F02: raw own keys such as __proto__ are rejected before SDK normalization; no prototype pollution', async () => {
  const { InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createServer } = await import('../server.mjs');
  let ran = 0;
  const server = createServer({ collectFn: async p => { ran += 1; return collect(p, { home, runner: okRunner }); }, readUi: async () => HTML });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const out = new Map();
  b.onmessage = m => { if (m.id !== undefined) out.set(m.id, m); };
  await b.start();
  const send = raw => b.send(typeof raw === 'string' ? JSON.parse(raw) : raw);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const cases = [
    '{"project":"woodland","__proto__":{"audit":true}}',
    '{"project":"woodland","constructor":{"prototype":{"audit":true}}}',
    '{"__proto__":{"project":"airlock"}}',
    'null',
    '["woodland"]'
  ];
  let id = 10;
  for (const args of cases) await send(`{"jsonrpc":"2.0","id":${id++},"method":"tools/call","params":{"name":"workspace_monitor","arguments":${args}}}`);
  await send(`{"jsonrpc":"2.0","id":${id++},"method":"tools/call","params":{"name":"workspace_info","arguments":{"__proto__":{}}}}`);
  await send('{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"workspace_monitor","arguments":{"project":"woodland"}}}');
  const deadline = Date.now() + 2000;
  while (out.size < cases.length + 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
  try {
    for (let i = 10; i < id; i++) {
      const r = out.get(i)?.result;
      assert.equal(r?.isError, true, `case ${i}`);
      assert.equal(r.content[0].text, 'Invalid arguments. Use one of the configured project identifiers and no other fields.');
    }
    assert.equal(ran, 1, 'only the clean request reached the collector');
    assert.equal(out.get(99).result.structuredContent.project, 'woodland');
    assert.equal(({}).audit, undefined);
    assert.equal(Object.prototype.audit, undefined);
  } finally { await server.close(); }
});

test('F15: MCP metadata comes from the dictionary', async () => {
  const { strings } = await import('../i18n/en.mjs');
  const { client, close } = await connect({ readUi: async () => HTML });
  try {
    assert.equal(client.getInstructions(), strings.mcp.instructions);
    assert.equal(client.getServerVersion().title, strings.mcp.serverTitle);
    const { tools } = await client.listTools();
    const monitor = tools.find(x => x.name === MONITOR_TOOL);
    const info = tools.find(x => x.name === INFO_TOOL);
    assert.equal(monitor.title, strings.mcp.monitorTitle);
    assert.equal(monitor.description, strings.mcp.monitorDescription);
    assert.equal(monitor.inputSchema.properties.project.description, strings.mcp.projectArgument);
    assert.equal(info.title, strings.mcp.infoTitle);
    assert.equal(info.description, strings.mcp.infoDescription);
    const { resources } = await client.listResources();
    assert.equal(resources[0].name, strings.mcp.resourceName);
    assert.equal(resources[0].description, strings.mcp.resourceDescription);
  } finally { await close(); }
});

test('S2-13: data and listings are refused before a successful initialize; ping is not', async () => {
  const { InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createServer } = await import('../server.mjs');
  let ran = 0;
  const server = createServer({ collectFn: async p => { ran += 1; return collect(p, { home, runner: okRunner }); }, readUi: async () => HTML });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const out = new Map();
  b.onmessage = m => { if (m.id !== undefined) out.set(m.id, m); };
  await b.start();
  const send = m => b.send({ jsonrpc: '2.0', ...m });
  await send({ id: 1, method: 'tools/call', params: { name: MONITOR_TOOL, arguments: { project: 'woodland' } } });
  await send({ id: 2, method: 'resources/read', params: { uri: MONITOR_URI } });
  await send({ id: 3, method: 'tools/list' });
  await send({ id: 4, method: 'resources/list' });
  await send({ id: 5, method: 'ping' });
  await send({ id: 6, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  await send({ id: 7, method: 'tools/call', params: { name: MONITOR_TOOL, arguments: { project: 'woodland' } } });
  const deadline = Date.now() + 2000;
  while (out.size < 7 && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
  try {
    for (const id of [1, 2, 3, 4]) {
      assert.equal(out.get(id)?.error?.code, -32600, `request ${id}`);
      assert.equal(out.get(id).error.message, 'The session is not initialized.');
    }
    assert.deepEqual(out.get(5).result, {});
    assert.ok(out.get(6).result.serverInfo);
    assert.equal(out.get(7).result.structuredContent.project, 'woodland', 'compliant sequence still works');
    assert.equal(ran, 1, 'the collector ran only after initialization');
  } finally { await server.close(); }
});
