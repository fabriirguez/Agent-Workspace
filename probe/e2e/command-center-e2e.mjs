#!/usr/bin/env node
// End-to-end demonstration of the v1.0 Engineering Command Center workflow
// against an isolated, synthetic test project (diagnostic; it runs real
// provider operations: Claude Code with Haiku and one Codex review).
//
//   AGENT_WORKSPACE_ROOT=<scratch root> node probe/e2e/command-center-e2e.mjs --project e2e --out <report.json>
//
// The workspace root (configuration, data) is a scratch directory; the
// project root is a synthetic sandbox under the home directory (required so
// the providers find the user's existing login). It drives the real MCP
// server through the official MCP client, exactly as the Claude Desktop model
// and the panel would (model-visible and app-only tools), then restarts the
// server and checks that the workspace recovers.
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { homedir } from 'node:os';
import { writeFileSync } from 'node:fs';
import { createServer } from '../../server.mjs';
import { createRegistry } from '../../workspace/registry.mjs';

const arg = n => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const project = arg('--project') ?? 'e2e';
const out = arg('--out');
const root = process.env.AGENT_WORKSPACE_ROOT;
if (!root) throw new Error('AGENT_WORKSPACE_ROOT must point at a scratch root');

const log = [];
const step = (name, data) => { log.push({ step: name, at: new Date().toISOString(), ...data }); console.log(`- ${name}: ${JSON.stringify(data).slice(0, 300)}`); };

async function connect() {
  const registry = createRegistry({ root, home: homedir() });
  const server = createServer({ registry, root });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'e2e-host', version: '0' });
  await client.connect(b);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(`${name}: ${r.content?.[0]?.text}`);
    return r.structuredContent;
  };
  return { client, call, close: () => client.close() };
}

async function waitTask(call, handle, limitMs = 8 * 60_000) {
  const started = Date.now();
  for (;;) {
    const { task } = await call('workspace_task_detail', { project, task: handle });
    if (['completed', 'failed', 'cancelled', 'rejected', 'interrupted'].includes(task.state)) return task;
    if (Date.now() - started > limitMs) throw new Error(`task ${handle} did not finish in time (state ${task.state})`);
    await new Promise(r => setTimeout(r, 3000));
  }
}

const summaryOf = task => ({
  handle: task.handle, provider: task.provider, kind: task.kind, state: task.state, reason: task.stateReason,
  session: task.session, usage: task.usage, result: task.result && {
    status: task.result.status, summary: task.result.summary.slice(0, 600),
    findings: task.result.findings.map(f => ({ title: f.title, severity: f.severity, evidence: f.evidence.map(e => `${e.file}${e.lines ? ':' + e.lines : ''}${e.verified ? '' : ' (unverified)'}`) }))
  }
});

let s = await connect();
// 1. Select the project.
const projects = await s.call('workspace_projects', {});
step('1-projects', { projects: projects.projects.map(p => `${p.id}:${p.active}:${p.rootsPresent}/${p.roots}:codex=${p.providers.codex}:vault=${p.vault}`) });

// Panel: an analyst profile on Haiku (read-only, may use subagents) and tight limits.
let settings = await s.call('workspace_settings', {});
settings = await s.call('workspace_settings_update', { revision: settings.revision, change: { kind: 'profile-upsert', profile: { id: 'e2e-analyst', label: 'E2E analyst (Haiku)', provider: 'claude-code', role: 'coordinator', access: 'read-only', model: 'haiku', instructions: '', projects: [project] } } });
settings = await s.call('workspace_settings_update', { revision: settings.revision, change: { kind: 'project-update', project: { id: project, limits: { maxBudgetUsd: 0.5, timeoutMinutes: 8, maxTurns: 30 } } } });
step('panel-settings', { revision: settings.revision, profiles: settings.agentProfiles.map(p => p.id) });

// 2. Project memory (owner-approved records, panel) and context retrieval (model).
await s.call('workspace_memory_write', { project, op: 'add', type: 'objective', title: 'Inventory must never go negative', body: 'Stock counts are business critical; removals must not allow negative stock.', tags: ['inventory'] });
await s.call('workspace_memory_write', { project, op: 'add', type: 'decision', title: 'Prices are rounded to cents', body: 'All computed prices are rounded to two decimals.', tags: ['pricing'] });
const context = await s.call('workspace_context', { project, purpose: 'inventory correctness review' });
step('2-memory-context', { bytes: context.context.bytes, sources: context.context.sources.length });

// 3. Knowledge graph.
const knowledge = await s.call('workspace_knowledge', { project, view: 'summary' });
const search = await s.call('workspace_knowledge', { project, view: 'search', query: 'store' });
step('3-knowledge', { state: knowledge.graph.state, nodes: knowledge.graph.nodes, edges: knowledge.graph.edges, hubs: knowledge.summary?.hubs.map(h => h.label).slice(0, 5), search: search.nodes.map(n => n.label).slice(0, 5) });

// 4-5. Structured task assigned to Claude Code (read-only, Haiku, memory included).
const created = await s.call('workspace_task_create', {
  project, title: 'Inventory and pricing correctness analysis', kind: 'analysis', profile: 'e2e-analyst', includeMemory: true,
  instructions: 'Analyze src/ for correctness problems against the project objectives and decisions. Use exactly one Explore subagent to map the modules first, then report each problem with file and line evidence.'
});
step('4-task-created', { handle: created.task.handle, state: created.task.state, provider: created.task.provider, access: created.task.access });

// 6-7. Observe agents and monitor progress.
let observed = null;
const t0 = Date.now();
for (;;) {
  const { task } = await s.call('workspace_task_detail', { project, task: created.task.handle });
  const agents = await s.call('workspace_agents', { project });
  const mine = agents.sessions.find(x => x.task === created.task.handle);
  if (mine) observed = { origin: mine.origin, task: mine.task, state: mine.state.value, agents: mine.agents.map(a => `${a.type}:${a.state.value}:${a.parent.provenance}`) };
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(task.state)) break;
  if (Date.now() - t0 > 8 * 60_000) throw new Error('analysis task timeout');
  await new Promise(r => setTimeout(r, 3000));
}
const analysis = (await s.call('workspace_task_detail', { project, task: created.task.handle })).task;
step('6-7-observed-session', observed ?? { observed: false });
// 8. Results.
step('8-analysis-result', summaryOf(analysis));

// 9. Independent Codex review of the analysis.
const review = await s.call('workspace_task_create', {
  project, title: 'Independent review of the correctness analysis', kind: 'review', provider: 'codex', contextFrom: [created.task.handle],
  instructions: 'Independently verify the findings of the referenced analysis against the code in src/. Confirm or refute each finding with evidence and add any missed problem.'
});
const reviewed = await waitTask(s.call, review.task.handle);
step('9-codex-review', summaryOf(reviewed));

// 10. Consolidated report.
const report = await s.call('workspace_report', { project, tasks: [created.task.handle, review.task.handle], title: 'Inventory service correctness' });
step('10-report', { sections: report.report.sections.length, markdownBytes: report.report.markdown.length });

// 11. Save approved findings to knowledge (vault) and memory (panel approvals).
const saved = await s.call('workspace_vault_save', { project, kind: 'report', title: 'Inventory service correctness', content: report.report.markdown, source: created.task.handle });
const proposal = await s.call('workspace_memory_propose', { project, type: 'review', title: 'Correctness review of inventory and pricing', body: report.report.markdown.slice(0, 7000), task: review.task.handle });
const approved = await s.call('workspace_memory_write', { project, op: 'approve', proposal: proposal.proposal.id });
const handoff = await s.call('workspace_handoff', { project, target: 'chatgpt', tasks: [created.task.handle, review.task.handle], includeMemory: true, purpose: 'Discuss the correctness findings' });
const integrations = await s.call('workspace_integrations', { refresh: true });
step('11-saved', { vaultPath: saved.saved.path, memoryRecord: approved.record?.id, handoffBytes: handoff.handoff.bytes, providers: integrations.providers.map(p => `${p.id}:${p.state}:${p.reason}`) });
await s.close();

// 12. Restart: a new server instance recovers tasks, memory, knowledge and agents.
s = await connect();
const tasksAfter = await s.call('workspace_tasks', { project });
const memoryAfter = await s.call('workspace_memory', { project });
const vaultAfter = await s.call('workspace_vault', { project, view: 'search', query: 'Inventory service correctness' });
const agentsAfter = await s.call('workspace_agents', { project });
step('12-recovered', {
  tasks: tasksAfter.tasks.map(x => `${x.handle}:${x.state}`), memory: memoryAfter.records.map(r => r.type),
  vaultHits: vaultAfter.notes.map(n => n.path), sessions: agentsAfter.sessions.map(x => `${x.origin}:${x.task ?? '-'}:${x.agentCount}`)
});
await s.close();

if (out) writeFileSync(out, JSON.stringify({ generatedBy: 'probe/e2e/command-center-e2e.mjs', project, steps: log }, null, 2) + '\n');
