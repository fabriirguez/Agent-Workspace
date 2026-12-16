// Behavioral tests of the Agent Explorer (v0.2.0): the real view controller
// driven through the simulated MCP Apps host (official AppBridge) connected to
// the real MCP server with an injected agent reader. Fixtures exist only here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { LIMITS } from '../shared/agents-contract.mjs';
import { VERSION, deferred, fakeTimers, snapshotFor, startHost, tick, waitFor } from './ui-host.mjs';
import { H, agentsFixture, at, detailFixture, event, hierarchyFixture, otherProjectFixture, sessionNode } from './ui-agents-fixtures.mjs';

const collect = async p => snapshotFor(p, { sessions: [{ label: 'Session 1', kind: 'interactive', status: 'idle' }] });
const hierarchy = async p => hierarchyFixture(p);

const item = (h, handle) => h.$('agents-tree').querySelector(`[role=treeitem][data-handle="${handle}"]`);
const row = node => node.firstElementChild;
const parentItem = node => node.parentElement.closest('[role=treeitem]');
const agentAncestors = node => { const out = []; for (let p = parentItem(node); p; p = parentItem(p)) if (p.dataset.kind === 'agent') out.push(p.dataset.handle); return out; };
const shownAgents = h => [...h.$('agents-tree').querySelectorAll('[data-kind=agent]')].filter(n => n.dataset.context !== 'true').map(n => n.dataset.handle).sort();
const emptyReason = (h, id) => h.$(id).querySelector('[data-empty]')?.dataset.empty;
const events = h => [...h.$('activity').querySelectorAll('.event')];
const active = h => h.window.document.activeElement;
const autoDelays = timers => timers.delays().filter(ms => ms !== 2500);
/** No placeholder leaks such as "null", "undefined", "NaN" or "[object Object]" in any panel (hidden ones included). */
const assertCleanText = h => assert.doesNotMatch(h.window.document.body.textContent, /null|undefined|NaN|\[object /);

// ---- Tree structure and provenance (AC-B06) ----------------------------------

test('AC-B06 tree: verified children nest at any depth; membership-only and unknown parents are never nested', async () => {
  const h = await startHost({ collect, agents: hierarchy });
  try {
    await h.view.selectProject('woodland');
    const tree = h.$('agents-tree').querySelector('[role=tree]');
    assert.equal(tree.getAttribute('aria-label'), strings.agents.treeLabel);
    assert.deepEqual([...tree.children].map(s => [s.dataset.handle, s.getAttribute('aria-level')]), [[H.S1, '1'], [H.S2, '1']], 'sessions are the roots');

    const a1 = item(h, H.A1);
    assert.equal(parentItem(a1).dataset.group, 'main');
    assert.equal(parentItem(parentItem(a1)).dataset.handle, H.S1);
    assert.equal(row(parentItem(a1)).querySelector('.name').textContent, strings.agents.mainThread);
    assert.deepEqual([H.A1, H.A2, H.A3].map(x => item(h, x).getAttribute('aria-level')), ['3', '4', '5']);
    assert.equal(parentItem(item(h, H.A2)), a1, 'verified child of an agent');
    assert.equal(parentItem(item(h, H.A3)), item(h, H.A2), 'nesting at any depth');

    for (const handle of [H.A4, H.A5]) {
      const node = item(h, handle);
      const group = parentItem(node);
      assert.equal(group.dataset.group, 'unverified', `${handle} is in the not-verified group`);
      assert.equal(row(group).querySelector('.name').textContent, strings.agents.unverifiedGroup);
      assert.deepEqual(agentAncestors(node), [], `${handle} is never drawn as a child of an agent`);
      assert.equal(node.getAttribute('aria-level'), '3');
    }
    assert.equal(parentItem(item(h, H.A4)).querySelector('ul[role=group]').className, 'unverified', 'dashed membership grouping');
    assert.equal(parentItem(item(h, H.A7)), item(h, H.A4), 'a verified edge below a membership-only agent is kept');
    assert.equal(parentItem(item(h, H.A6)).dataset.group, 'detached', 'a verified parent that is not listed is not invented');
    assert.equal(row(parentItem(item(h, H.A6))).querySelector('.name').textContent, strings.agents.detachedGroup);

    const edge = handle => row(item(h, handle)).querySelector('[data-edge]');
    assert.equal(edge(H.A1).textContent, strings.agents.provenance['verified-immediate-parent']);
    assert.equal(edge(H.A4).textContent, strings.agents.provenance['session-membership']);
    assert.equal(edge(H.A4).dataset.edge, 'session-membership');
    assert.equal(edge(H.A5).textContent, strings.agents.provenance['unknown-parent']);
    assert.equal(item(h, H.A5).dataset.conflict, 'true');
    assert.equal(row(item(h, H.A5)).querySelector('[data-conflict=true]').textContent, strings.agents.conflict);
    assert.equal(row(item(h, H.A1)).querySelector('[data-conflict]'), null);

    const stateChip = handle => row(item(h, handle)).querySelector('[data-state]');
    assert.equal(stateChip(H.A1).textContent, t('agents.stateWithProvenance', { state: strings.agents.state.running, provenance: strings.agents.stateProvenance.observed }));
    assert.equal(stateChip(H.A2).textContent, t('agents.stateWithProvenance', { state: strings.agents.state.stopped, provenance: strings.agents.stateProvenance.observed }));
    assert.equal(stateChip(H.A3).dataset.provenance, 'inferred');
    assert.equal(stateChip(H.A3).textContent, t('agents.stateWithProvenance', { state: strings.agents.state.interrupted, provenance: strings.agents.stateProvenance.inferred }));
    assert.doesNotMatch(h.$('agents-tree').textContent, /Completed|Succeeded|Success/i, 'an observed stop is never presented as success');

    const counter = (handle, name) => row(item(h, handle)).querySelector(`[data-counter=${name}]`)?.textContent;
    assert.equal(counter(H.A2, 'resumptions'), t('agents.resumptions', { count: 1 }));
    assert.equal(counter(H.A2, 'resume-requests'), t('agents.resumeRequests', { count: 2 }));
    assert.equal(counter(H.A3, 'ambiguous-starts'), t('agents.ambiguousStarts', { count: 1 }));
    assert.equal(counter(H.A5, 'launch-failed'), strings.agents.launchFailed);
    assert.equal(counter(H.A1, 'resumptions'), undefined);
    assert.equal(row(item(h, H.A4)).querySelector('[data-mode]').textContent, strings.agents.mode.background);
    assert.equal(row(item(h, H.A5)).querySelector('[data-mode]').textContent, strings.agents.mode.unknown);
    assert.equal(row(item(h, H.A2)).querySelector('.type').textContent, 'probe-reader');
    assert.match(row(item(h, H.A2)).textContent, new RegExp(strings.agents.category.custom));
    assert.match(row(item(h, H.A5)).textContent, new RegExp(strings.agents.untyped));

    const s2 = tree.children[1];
    assert.equal(s2.hasAttribute('aria-expanded'), false, 'a session without agents is a leaf');
    assert.match(s2.textContent, new RegExp(strings.agents.noAgents));
    assert.equal(tree.querySelectorAll('[data-kind=agent]').length, 7, 'every agent is shown exactly once');
    assert.equal(h.text('agents-count'), t('agents.totalCount', { total: 7 }));
    assertCleanText(h);
    for (const li of tree.querySelectorAll('[role=treeitem]')) {
      assert.ok(h.$(li.getAttribute('aria-labelledby')), 'every tree item has an accessible name');
      assert.ok(li.getAttribute('aria-posinset') && li.getAttribute('aria-setsize'));
    }
  } finally { await h.close(); }
});

test('tree keyboard: arrows, Home/End and Right/Left move, expand and collapse; Enter opens the detail; state survives a refresh', async () => {
  let reads = 0;
  // Every read returns new data (one more activity entry), so each refresh re-renders the tree.
  const changing = async p => { reads += 1; const d = hierarchyFixture(p); d.activity.push(event(-1 + reads / 100, 'agent-started', H.S1, H.A6)); return d; };
  const h = await startHost({ collect, agents: changing, detail: async (p, handle) => detailFixture(p, handle, { label: 'Agent 1' }) });
  try {
    await h.view.selectProject('woodland');
    h.view.selectTab('agents');
    const tree = h.$('agents-tree');
    const s1 = tree.querySelector(`[data-handle="${H.S1}"]`);
    const mainGroup = tree.querySelector(`[data-key="${H.S1}:main"]`);
    assert.equal(s1.tabIndex, 0, 'roving tabindex starts on the first item');
    assert.equal([...tree.querySelectorAll('[role=treeitem]')].filter(i => i.tabIndex === 0).length, 1);
    s1.focus();
    h.key(s1, 'ArrowDown');
    assert.equal(active(h), mainGroup);
    h.key(active(h), 'ArrowLeft');
    assert.equal(mainGroup.getAttribute('aria-expanded'), 'false');
    assert.equal(mainGroup.querySelector('ul[role=group]').hidden, true);
    h.key(active(h), 'ArrowDown');
    assert.equal(active(h).dataset.key, `${H.S1}:unverified`, 'collapsed children are skipped');
    h.key(active(h), 'ArrowUp');
    h.key(active(h), 'ArrowRight');
    assert.equal(mainGroup.getAttribute('aria-expanded'), 'true');
    h.key(active(h), 'ArrowRight');
    assert.equal(active(h), item(h, H.A1), 'Right on an expanded item moves to its first child');
    h.key(active(h), 'ArrowLeft');
    assert.equal(item(h, H.A1).getAttribute('aria-expanded'), 'false');
    h.key(active(h), 'ArrowLeft');
    assert.equal(active(h), mainGroup, 'Left on a collapsed item moves to its parent');
    h.key(active(h), 'End');
    assert.equal(active(h).dataset.handle, H.S2);
    h.key(active(h), 'Home');
    assert.equal(active(h), s1);
    assert.equal([...tree.querySelectorAll('[role=treeitem]')].filter(i => i.tabIndex === 0).length, 1);

    item(h, H.A1).focus();
    h.key(item(h, H.A1), 'Enter');
    await waitFor(() => h.$('agent-detail').dataset.status === 'ok', { message: 'detail loaded' });
    assert.deepEqual(h.detailCalls.map(c => [c.project, c.handle]), [['woodland', H.A1]]);
    assert.equal(active(h), h.$('detail-title'), 'opening with the keyboard moves focus to the detail');
    assert.equal(item(h, H.A1).getAttribute('aria-selected'), 'true');

    const before = item(h, H.A1);
    await h.view.refresh();
    assert.notEqual(item(h, H.A1), before, 'changed data re-rendered the tree');
    assert.equal(item(h, H.A1).getAttribute('aria-expanded'), 'false', 'collapsed state survives a refresh');
    assert.equal(item(h, H.A1).getAttribute('aria-selected'), 'true');
    await waitFor(() => h.detailCalls.length === 2, { message: 'open detail follows the refresh' });

    // Focus inside the tree is restored onto the same item after a re-render.
    item(h, H.A4).focus();
    await h.view.refresh();
    assert.equal(active(h), item(h, H.A4));
    assert.equal(item(h, H.A4).tabIndex, 0);

    h.key(h.$('detail-title'), 'Escape');
    assert.equal(h.$('agent-detail').hidden, true);
    assert.equal(item(h, H.A1).hasAttribute('aria-selected'), false);
    assert.equal(active(h), item(h, H.A1), 'closing returns focus to the agent');
  } finally { await h.close(); }
});

test('agents search and filters: label/type search, state, provenance and mode filters, context ancestors and a filtered empty state', async () => {
  const h = await startHost({ collect, agents: hierarchy });
  try {
    await h.view.selectProject('woodland');
    h.view.selectTab('agents');
    h.change(h.$('agent-search'), 'probe');
    assert.deepEqual(shownAgents(h), [H.A2, H.A4]);
    assert.equal(item(h, H.A1).dataset.context, 'true', 'the parent is kept for context');
    assert.equal(item(h, H.A3), null);
    assert.equal(parentItem(item(h, H.A4)).dataset.group, 'unverified', 'filtering never moves an agent under another one');
    assert.equal(h.text('agents-count'), t('agents.shownCount', { shown: 2, total: 7 }));
    h.change(h.$('agent-search'), 'PLAN');
    assert.deepEqual(shownAgents(h), [H.A3], 'search covers the type, case-insensitively');
    h.change(h.$('agent-search'), '');

    h.change(h.$('filter-state'), 'running');
    assert.deepEqual(shownAgents(h), [H.A1]);
    h.change(h.$('filter-state'), 'all');
    h.change(h.$('filter-provenance'), 'session-membership');
    assert.deepEqual(shownAgents(h), [H.A4]);
    h.change(h.$('filter-provenance'), 'unknown-parent');
    assert.deepEqual(shownAgents(h), [H.A5]);
    h.change(h.$('filter-provenance'), 'conflict');
    assert.deepEqual(shownAgents(h), [H.A5]);
    h.change(h.$('filter-provenance'), 'all');
    h.change(h.$('filter-background'), 'background');
    assert.deepEqual(shownAgents(h), [H.A1, H.A4]);
    assert.equal(h.$('agents-tree').querySelector(`[data-handle="${H.S2}"]`), null, 'sessions without matches are hidden while filtering');

    h.change(h.$('agent-search'), 'no-such-agent');
    assert.equal(emptyReason(h, 'agents-tree'), 'filtered');
    assert.match(h.text('agents-tree'), new RegExp(strings.agents.empty.filteredTitle));
    h.click(h.$('agents-tree').querySelector('[data-action=clear-filters]'));
    assert.equal(shownAgents(h).length, 7);
    assert.equal(h.$('agent-search').value, '');
    assert.equal(h.$('filter-background').value, 'all');
    assert.equal(active(h), h.$('agent-search'));

    // Filters persist across an automatic or manual refresh.
    h.change(h.$('filter-state'), 'running');
    await h.view.refresh();
    assert.deepEqual(shownAgents(h), [H.A1]);
  } finally { await h.close(); }
});

// ---- Agent detail ---------------------------------------------------------------

test('agent detail: calls workspace_agent_detail with the handle and shows fields, notes and the timeline', async () => {
  const h = await startHost({ collect, agents: hierarchy, detail: async (p, handle) => detailFixture(p, handle) });
  try {
    await h.view.selectProject('woodland');
    h.view.selectTab('agents');
    assert.equal(h.$('agent-detail').hidden, true);
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.$('agent-detail').dataset.status === 'ok', { message: 'detail' });
    assert.deepEqual(h.detailCalls.map(c => [c.project, c.handle]), [['woodland', H.A2]]);
    assert.equal(h.$('agent-detail').hidden, false);
    assert.ok(h.$('agents-layout').classList.contains('has-detail'));
    assert.equal(h.text('detail-title'), 'Agent 2');
    const fields = Object.fromEntries([...h.$('detail-body').querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent]));
    const F = strings.detail.fields;
    assert.equal(fields[F.handle], H.A2);
    assert.equal(fields[F.session], 'Session 1');
    assert.equal(fields[F.parent], 'Agent 1', 'parent label resolved from the tree');
    assert.equal(fields[F.parentLink], strings.agents.provenance['verified-immediate-parent']);
    assert.equal(fields[F.children], 'Agent 3');
    assert.equal(fields[F.evidence], strings.evidence['subagent-stop']);
    assert.equal(fields[F.resumeRequests], '2');
    assert.equal(fields[F.launch], 'completed');
    assert.match(h.text('detail-body'), new RegExp(strings.agents.stopNotSuccess));
    assert.match(h.text('detail-body'), new RegExp(strings.detail.resumeRequestsNote));
    assertCleanText(h);
    const timeline = [...h.$('detail-body').querySelectorAll('.event')];
    assert.deepEqual(timeline.map(e => e.dataset.kind), ['agent-started', 'agent-stopped', 'agent-restarted', 'agent-stopped'], 'oldest first');
    assert.equal(timeline[3].dataset.provenance, 'inferred');
    assert.equal(timeline[3].querySelector('[data-provenance]').textContent, strings.activity.provenance.inferred);
    h.click(h.$('detail-close'));
    assert.equal(h.$('agent-detail').hidden, true);
    assert.equal(h.view.state.detail, null);
  } finally { await h.close(); }
});

test('agent detail: a superseded, mismatched or other-project detail result is discarded', async () => {
  const gates = new Map();
  let override = null;
  const h = await startHost({
    collect,
    agents: async p => (p === 'woodland' ? hierarchyFixture(p) : otherProjectFixture(p)),
    detail: async (p, handle) => { if (gates.has(handle)) await gates.get(handle).promise; return detailFixture(p, handle, { label: handle === H.A1 ? 'Agent 1' : handle === H.A3 ? 'Agent 3' : 'Agent 2' }); },
    interceptTool: async (params, forward) => (params.name === 'workspace_agent_detail' && override ? override(params) : forward())
  });
  try {
    await h.view.selectProject('woodland');
    gates.set(H.A1, deferred());
    h.click(row(item(h, H.A1)));
    await waitFor(() => h.detailCalls.length === 1);
    assert.equal(h.$('agent-detail').dataset.status, 'loading');
    assert.equal(h.text('detail-body'), strings.detail.loading);
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.$('agent-detail').dataset.status === 'ok' && h.$('agent-detail').dataset.handle === H.A2, { message: 'second detail' });
    gates.get(H.A1).resolve();
    await tick(40);
    assert.equal(h.text('detail-title'), 'Agent 2', 'the late result of the first request is discarded');
    assert.equal(h.view.state.detail.handle, H.A2);

    // A response for another agent is rejected.
    override = async () => ({ content: [], structuredContent: { ...detailFixture('woodland', H.A3), projectLabel: 'Woodland', app: { name: 'agent-workspace', version: VERSION } } });
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.$('agent-detail').dataset.status === 'error', { message: 'mismatch' });
    assert.equal(h.text('detail-body'), strings.status.mismatchedResult);
    // A result for the right handle but another session than the tree shows is rejected (follow-up review).
    override = async () => ({ content: [], structuredContent: { ...detailFixture('woodland', H.A2), session: { handle: 'S-ZZZZZZ', label: 'Session 9' }, projectLabel: 'Woodland', app: { name: 'agent-workspace', version: VERSION } } });
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.$('agent-detail').dataset.status === 'error', { message: 'session mismatch' });
    assert.equal(h.text('detail-body'), strings.status.mismatchedResult);
    // An invalid detail payload is rejected before rendering.
    override = async () => ({ content: [], structuredContent: { ...detailFixture('woodland', H.A2), projectLabel: 'Woodland', app: { name: 'agent-workspace', version: VERSION }, transcript: 'SECRET' } });
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.text('detail-body') === strings.status.unrecognized, { message: 'invalid detail' });
    assert.doesNotMatch(h.window.document.body.textContent, /SECRET/);
    override = null;

    // A project switch closes the panel and discards a pending detail.
    gates.set(H.A3, deferred());
    h.click(row(item(h, H.A3)));
    await waitFor(() => h.detailCalls.at(-1)?.handle === H.A3);
    await h.view.selectProject('airlock');
    assert.equal(h.$('agent-detail').hidden, true);
    gates.get(H.A3).resolve();
    await tick(40);
    assert.equal(h.$('agent-detail').hidden, true);
    assert.equal(h.view.state.detail, null);
    assert.doesNotMatch(h.text('agent-detail'), /Agent 3/);
  } finally { await h.close(); }
});

// ---- Activity -----------------------------------------------------------------------

test('activity: local times, kinds, session and agent labels, observed vs inferred markers and filters', async () => {
  const h = await startHost({ collect, agents: hierarchy });
  try {
    await h.view.selectProject('woodland');
    h.view.selectTab('activity');
    assert.equal(h.$('view-activity').hidden, false);
    const list = events(h);
    assert.equal(list.length, 10);
    const first = list[0];
    assert.equal(first.dataset.kind, 'session-started');
    assert.equal(first.querySelector('time').getAttribute('datetime'), at(-5));
    assert.equal(first.querySelector('time').textContent, new Date(at(-5)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    assert.equal(first.querySelector('.kind').textContent, strings.activity.kinds['session-started']);
    assert.equal(first.querySelector('.who').textContent, 'Session 2');
    const inferred = list.filter(e => e.dataset.provenance === 'inferred');
    assert.equal(inferred.length, 1);
    assert.equal(inferred[0].querySelector('[data-provenance]').textContent, strings.activity.provenance.inferred);
    assert.deepEqual([...inferred[0].querySelectorAll('.who span')].map(s => s.textContent), ['Session 1', 'Agent 3']);
    assert.equal(list.filter(e => e.dataset.provenance === 'observed').every(e => e.querySelector('[data-provenance]').textContent === strings.activity.provenance.observed), true);
    const returned = list.find(e => e.dataset.kind === 'launch-returned');
    assert.match(returned.textContent, new RegExp(t('activity.related', { label: 'Agent 1' })));
    assert.equal(returned.querySelector('code').textContent, 'async_launched');
    assert.equal(h.text('activity-count'), t('activity.shownCount', { shown: 10, total: 10 }));
    assertCleanText(h);

    h.change(h.$('activity-kind'), 'agent-started');
    assert.deepEqual(events(h).map(e => e.dataset.kind), ['agent-started', 'agent-started']);
    h.change(h.$('activity-kind'), 'all');
    const scopes = [...h.$('activity-scope').querySelectorAll('option')].map(o => o.value);
    assert.ok(scopes.includes(`session:${H.S2}`) && scopes.includes(`agent:${H.A2}`));
    h.change(h.$('activity-scope'), `agent:${H.A2}`);
    assert.equal(events(h).length, 4, 'agent scope covers acting and related agent');
    h.change(h.$('activity-scope'), `session:${H.S2}`);
    assert.equal(events(h).length, 1);
    h.change(h.$('activity-kind'), 'launch-failed');
    assert.equal(emptyReason(h, 'activity'), 'filtered');
    assert.equal(h.$('activity-more').hidden, true);
  } finally { await h.close(); }
});

test('activity: rendering is bounded and pages through a full-size timeline', async () => {
  const many = Array.from({ length: LIMITS.maxActivity }, (_, i) => event(-i, 'agent-started', H.S1, H.A1));
  const h = await startHost({ collect, agents: async p => ({ ...hierarchyFixture(p), activity: many, activityTruncated: true }) });
  try {
    await h.view.selectProject('woodland');
    assert.equal(events(h).length, 100);
    assert.equal(h.$('activity-more').hidden, false);
    assert.equal(h.text('activity-more'), t('activity.more', { count: 100 }));
    h.click(h.$('activity-more'));
    assert.equal(events(h).length, 200);
    h.click(h.$('activity-more'));
    assert.equal(events(h).length, 300);
    assert.equal(h.$('activity-more').hidden, true);
    assert.equal(h.text('activity-note'), strings.activity.truncated);
    assert.equal(h.$('ov-activity').querySelectorAll('.event').length, 8, 'the overview shows only the latest items');
  } finally { await h.close(); }
});

// ---- Overview ---------------------------------------------------------------------

test('overview: agent counts, engine state, running agents, latest activity and the session/knowledge summary', async () => {
  const h = await startHost({ collect, agents: hierarchy, detail: async (p, handle) => detailFixture(p, handle, { label: 'Agent 1' }) });
  try {
    assert.equal(h.view.state.tab, 'overview');
    assert.equal(h.$('view-overview').hidden, false);
    await h.view.selectProject('woodland');
    const count = k => h.$('ov-counts').querySelector(`[data-count=${k}] .metric`).textContent;
    assert.deepEqual(['sessions', 'agents', 'running', 'verifiedEdges', 'membershipOnly', 'unknownParents', 'inferredStates'].map(count), ['2', '7', '1', '5', '1', '1', '2']);
    assert.equal(h.$('ov-engine').dataset.engine, 'ok');
    assert.match(h.text('ov-engine'), new RegExp(strings.overview.engineState.ok));
    assert.match(h.text('ov-engine'), new RegExp(t('overview.window', { hours: 24 })));
    assert.match(h.text('ov-engine'), new RegExp(strings.overview.liveness.available));
    const running = [...h.$('ov-running').querySelectorAll('[data-action=open-agent]')];
    assert.deepEqual(running.map(b => b.dataset.handle), [H.A1], 'only agents in the running state; an unconfirmed one is not listed');
    const latest = [...h.$('ov-activity').querySelectorAll('.event')];
    assert.equal(latest.length, 8);
    assert.equal(latest[0].dataset.kind, 'session-started');
    assert.equal(h.text('ov-cli'), t('overview.cliSessions', { total: 1, idle: 1 }));
    assert.equal(h.$('ov-knowledge').querySelectorAll('.knowledge-row').length, 3);
    assertCleanText(h);
    h.click(running[0]);
    assert.equal(h.view.state.tab, 'agents');
    assert.equal(h.$('view-agents').hidden, false);
    assert.equal(h.$('view-overview').hidden, true);
    await waitFor(() => h.$('agent-detail').dataset.status === 'ok');
    assert.equal(h.detailCalls[0].handle, H.A1);
  } finally { await h.close(); }
});

test('tabs: tablist semantics and keyboard navigation between the nine views', async () => {
  const h = await startHost({ collect });
  try {
    // v1.0: Sessions moved into Agents; Tasks, Memory, Integrations and Settings were added.
    const VIEWS = ['overview', 'agents', 'tasks', 'activity', 'knowledge', 'memory', 'reports', 'integrations', 'settings'];
    const tabs = [...h.$('tabs').querySelectorAll('[role=tab]')];
    assert.deepEqual(tabs.map(b => b.dataset.tab), VIEWS);
    assert.deepEqual(tabs.map(b => b.querySelector('.tab-label').textContent), VIEWS.map(k => strings.tabs[k]));
    assert.deepEqual(tabs.map(b => b.textContent), VIEWS.map(k => strings.tabs[k]), 'no badge text without pending items');
    assert.equal(h.$('tabs').getAttribute('role'), 'tablist');
    tabs[0].focus();
    h.key(tabs[0], 'ArrowRight');
    assert.equal(active(h), tabs[1]);
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(tabs[0].getAttribute('aria-selected'), 'false');
    assert.equal(h.$('view-agents').hidden, false);
    h.key(tabs[1], 'End');
    assert.equal(h.view.state.tab, 'settings');
    h.key(active(h), 'ArrowRight');
    assert.equal(h.view.state.tab, 'overview', 'wraps around');
    h.key(active(h), 'ArrowLeft');
    assert.equal(h.view.state.tab, 'settings');
    h.key(active(h), 'ArrowUp');
    assert.equal(h.view.state.tab, 'integrations', 'Up/Down also move (vertical sidebar)');
    h.key(active(h), 'ArrowDown');
    assert.equal(h.view.state.tab, 'settings');
    h.key(active(h), 'Home');
    assert.equal(h.view.state.tab, 'overview');
    for (const tab of tabs) {
      const panel = h.$(tab.getAttribute('aria-controls'));
      assert.equal(panel.getAttribute('role'), 'tabpanel');
      assert.equal(panel.getAttribute('aria-labelledby'), tab.id);
      assert.equal(tab.tabIndex, tab.getAttribute('aria-selected') === 'true' ? 0 : -1);
    }
  } finally { await h.close(); }
});

// ---- Empty, error and disconnected states ---------------------------------------------

test('empty states: no-data explains the hooks; unavailable, no recent sessions and loading are explicit', async () => {
  const h = await startHost({ collect }); // default reader: engine "no-data"
  try {
    assert.equal(emptyReason(h, 'agents-tree'), 'idle');
    await h.view.selectProject('woodland');
    assert.equal(emptyReason(h, 'agents-tree'), 'no-data');
    assert.match(h.text('agents-tree'), new RegExp(strings.agents.empty.noDataBody));
    assert.equal(emptyReason(h, 'activity'), 'no-data');
    assert.equal(h.$('ov-engine').dataset.engine, 'no-data');
    assert.match(h.text('ov-engine'), new RegExp(strings.agents.empty.noDataBody));
    assert.equal(h.$('ov-counts').querySelector('[data-count=agents] .metric').textContent, '0');
    assert.equal(h.$('agents-tree').querySelector('[role=tree]'), null, 'no sample agents are ever shown');
    assert.equal(h.text('message'), strings.status.realData);
    assertCleanText(h);
  } finally { await h.close(); }

  const gate = deferred();
  let mode = 'unavailable';
  const h2 = await startHost({
    collect,
    agents: async p => {
      if (mode === 'pending') { await gate.promise; mode = 'none'; }
      if (mode === 'unavailable') return agentsFixture(p, { engine: { state: 'unavailable', liveness: 'unavailable' } });
      return agentsFixture(p, { sessions: [], windowHours: 24 });
    }
  });
  try {
    await h2.view.selectProject('airlock');
    assert.equal(emptyReason(h2, 'agents-tree'), 'unavailable');
    assert.match(h2.text('agents-tree'), new RegExp(strings.agents.empty.unavailableBody));
    assert.equal(h2.$('ov-engine').dataset.engine, 'unavailable');
    mode = 'pending';
    const switching = h2.view.selectProject('smithy');
    await waitFor(() => emptyReason(h2, 'agents-tree') === 'loading', { message: 'loading state' });
    assert.equal(h2.$('ov-engine').dataset.engine, 'loading');
    gate.resolve();
    await switching;
    assert.equal(emptyReason(h2, 'agents-tree'), 'no-sessions');
    assert.match(h2.text('agents-tree'), new RegExp(t('agents.empty.noSessionsBody', { hours: 24 })));
    assertCleanText(h2);
  } finally { await h2.close(); }
});

test('error state: an agent read failure clears stale agent data and shows only dictionary messages', async () => {
  let fail = false;
  const h = await startHost({ collect, agents: async p => { if (fail) throw new Error('/Users/private/.agent-workspace/data'); return hierarchyFixture(p); } });
  try {
    await h.view.selectProject('woodland');
    assert.ok(item(h, H.A1));
    fail = true;
    await h.view.refresh();
    assert.equal(h.view.state.agents.status, 'error');
    assert.equal(h.view.state.agents.data, null);
    assert.equal(emptyReason(h, 'agents-tree'), 'error');
    assert.match(h.text('agents-tree'), new RegExp(strings.errors.internal));
    assert.equal(item(h, H.A1), null, 'stale agents are gone');
    assert.equal(h.$('ov-counts').querySelector('[data-count=agents] .metric').textContent, strings.metrics.empty);
    assert.equal(h.$('ov-activity').querySelector('.event'), null);
    assert.equal(h.text('message'), t('status.agentsFailed', { message: strings.errors.internal }));
    assert.equal(h.$('message').dataset.level, 'error');
    assert.equal(h.text('total'), '1', 'session data from Claude Code is kept: it is current');
    assert.doesNotMatch(h.window.document.body.textContent, /\/Users\/private/);
    assertCleanText(h);
  } finally { await h.close(); }
});

test('disconnected state: agent panels are cleared and explain the disconnection', async () => {
  const h = await startHost({ collect, agents: hierarchy });
  try {
    await h.view.selectProject('woodland');
    await h.bridge.close();
    await waitFor(() => h.$('connection').dataset.state === 'disconnected');
    assert.equal(emptyReason(h, 'agents-tree'), 'disconnected');
    assert.equal(emptyReason(h, 'activity'), 'disconnected');
    assert.equal(h.$('ov-engine').dataset.engine, 'disconnected');
    assert.equal(h.view.state.agents.data, null);
    assert.equal(h.text('auto-status'), strings.autoRefresh.disconnected);
    assert.equal(h.$('auto-refresh').disabled, true);
    assertCleanText(h);
  } finally { await h.close(); }
});

// ---- Validation and correlation ---------------------------------------------------------

test('invalid agent payloads are rejected by the view before any DOM change', async () => {
  let override = null;
  const h = await startHost({ collect, agents: hierarchy, interceptTool: async (params, forward) => (params.name === 'workspace_agents' && override ? override(params) : forward()) });
  const valid = () => ({ ...hierarchyFixture('woodland'), projectLabel: 'Woodland', app: { name: 'agent-workspace', version: VERSION } });
  const mutate = fn => { const d = valid(); fn(d); return d; };
  const bad = [
    mutate(d => { d.prompt = 'SECRET-1'; }),
    mutate(d => { d.sessions[0].agents[0].handle = 'a_0123456789ab'; d.sessions[0].agents[0].label = 'SECRET-2'; }),
    mutate(d => { d.sessions[0].agents[1].parent.provenance = 'guessed'; d.sessions[0].agents[1].label = 'SECRET-3'; }),
    mutate(d => { d.activity[0].kind = 'tool-output'; d.sessions[0].label = 'SECRET-4'; }),
    mutate(d => { d.sessions[0].agents[0].transcript = 'SECRET-5'; }),
    mutate(d => { d.observedAt = 'yesterday'; d.sessions[0].label = 'SECRET-6'; })
  ];
  try {
    for (const payload of bad) {
      override = null;
      await h.view.refresh();
      assert.equal(h.view.state.agents.status, 'ok', 'valid data before each attempt');
      const added = [];
      const mo = new h.window.MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) added.push(n.textContent); });
      mo.observe(h.window.document.body, { childList: true, subtree: true, characterData: true });
      override = async () => ({ content: [], structuredContent: payload });
      await h.view.refresh();
      await tick(0);
      for (const r of mo.takeRecords()) for (const n of r.addedNodes) added.push(n.textContent);
      mo.disconnect();
      assert.equal(h.view.state.agents.status, 'error');
      assert.equal(h.view.state.agents.data, null);
      assert.equal(h.text('message'), t('status.agentsFailed', { message: strings.status.unrecognized }));
      assert.doesNotMatch(added.join('\n'), /SECRET|a_0123456789ab/, 'nothing from the invalid payload was ever inserted');
      assert.doesNotMatch(h.window.document.body.textContent, /SECRET|a_0123456789ab/);
    }
    // A valid payload for another project than requested is rejected too.
    override = async () => ({ content: [], structuredContent: { ...valid(), project: 'airlock', projectLabel: 'Airlock Lab' } });
    await h.view.refresh();
    assert.equal(h.view.state.agents.status, 'error');
    assert.equal(h.text('message'), t('status.agentsFailed', { message: strings.status.mismatchedResult }));
  } finally { await h.close(); }
});

test('project switch: a late agents result of the previous project is discarded and its server read aborted', async () => {
  const gate = deferred();
  let signal;
  const h = await startHost({ collect, agents: async (p, opts) => { if (p === 'woodland') { signal = opts.signal; await gate.promise; return hierarchyFixture(p); } return otherProjectFixture(p); } });
  try {
    const first = h.view.selectProject('woodland');
    await waitFor(() => h.agentCalls.length === 1);
    assert.equal(emptyReason(h, 'agents-tree'), 'loading');
    await h.view.selectProject('airlock');
    await waitFor(() => signal.aborted, { message: 'server-side abort of the superseded read' });
    gate.resolve();
    await first;
    await tick(40);
    assert.equal(h.view.state.agents.data.project, 'airlock');
    assert.ok(item(h, 'A-QQQQQQ'));
    assert.equal(item(h, H.A1), null, 'nothing from the previous project is rendered');
    assert.equal(h.$('project').value, 'airlock');
  } finally { await h.close(); }
});

test('host result: an accepted initial result is followed by an agents read without taking ownership; new input aborts it', async () => {
  const timers = fakeTimers();
  const gate = deferred();
  let signal;
  const h = await startHost({ timers, collect, agents: async (p, opts) => { if (p === 'airlock') { signal = opts.signal; await gate.promise; } return hierarchyFixture(p); } });
  try {
    await h.bridge.sendToolInput({ arguments: { project: 'woodland' } });
    await waitFor(() => h.view.state.host.phase === 'awaiting');
    assert.equal(timers.fire(10000), 1);
    assert.equal(h.agentCalls.length + h.calls.length, 0, 'no automatic cycle while the host request is pending');
    assert.deepEqual(autoDelays(timers), [10000], 'the automatic refresh is re-armed');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('woodland') });
    await waitFor(() => h.view.state.agents.status === 'ok' && h.view.state.inflight === null, { message: 'follow-up agents read' });
    assert.deepEqual(h.agentCalls.map(c => c.project), ['woodland']);
    assert.equal(h.calls.length, 0, 'the host result is not read again');
    assert.equal(h.view.state.owner, 'host');
    assert.ok(item(h, H.A1));

    // The host may still send a new input; a pending follow-up is aborted.
    await h.bridge.sendToolInput({ arguments: { project: 'airlock' } });
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('airlock') });
    await waitFor(() => h.agentCalls.length === 2);
    await h.bridge.sendToolInput({ arguments: { project: 'smithy' } });
    await waitFor(() => signal.aborted, { message: 'follow-up aborted' });
    assert.equal(h.view.state.agents.status, 'idle');
    await h.bridge.sendToolResult({ content: [], structuredContent: snapshotFor('smithy') });
    await waitFor(() => h.view.state.agents.data?.project === 'smithy');
    gate.resolve();
    await tick(40);
    assert.equal(h.view.state.agents.data.project, 'smithy', 'the aborted follow-up never renders');
  } finally { await h.close(); }
});

// ---- Automatic refresh (AC-B13) ---------------------------------------------------------

test('AC-B13 automatic refresh: every 10 s while connected and visible, strictly one cycle at a time', async () => {
  const timers = fakeTimers();
  let gate = null;
  const h = await startHost({ timers, collect: async p => { if (gate) await gate.promise; return collect(p); }, agents: hierarchy });
  try {
    assert.deepEqual(autoDelays(timers), [10000]);
    assert.equal(h.$('auto-refresh').checked, true, 'on by default');
    assert.equal(h.text('auto-status'), t('autoRefresh.every', { seconds: 10 }));
    assert.equal(h.text('auto-label'), strings.autoRefresh.label);
    gate = deferred();
    assert.equal(timers.fire(10000), 1);
    await waitFor(() => h.calls.length === 1 && h.agentCalls.length === 1, { message: 'automatic cycle' });
    assert.deepEqual(autoDelays(timers), [], 'no timer while a cycle runs');
    h.view.auto.arm();
    assert.deepEqual(autoDelays(timers), [], 'arming while a cycle runs is refused');
    assert.equal(h.$('refresh').disabled, true, 'no manual cycle in parallel');
    assert.notEqual(h.text('message'), strings.status.querying, 'automatic cycles do not announce themselves');
    gate.resolve();
    gate = null;
    await waitFor(() => h.view.state.inflight === null);
    assert.deepEqual(autoDelays(timers), [10000]);
    assert.ok(item(h, H.A1));
    // An automatic refresh that returns the same data leaves the tree, focus and selects untouched.
    h.view.selectTab('agents');
    const node = item(h, H.A2);
    node.focus();
    const scope = h.$('activity-scope').firstElementChild;
    timers.fire(10000);
    await waitFor(() => h.calls.length === 2 && h.view.state.inflight === null);
    assert.equal(item(h, H.A2), node, 'same element: no re-render');
    assert.equal(active(h), node, 'focus kept');
    assert.equal(h.$('activity-scope').firstElementChild, scope, 'select options untouched');
    // A manual refresh restarts the countdown after it settles.
    const manual = h.view.refresh();
    assert.deepEqual(autoDelays(timers), []);
    await manual;
    assert.deepEqual(autoDelays(timers), [10000]);
    timers.fire(10000);
    await waitFor(() => h.calls.length === 4 && h.view.state.inflight === null);
    assert.equal(h.agentCalls.length, 4);
    assert.deepEqual(autoDelays(timers), [10000]);
  } finally { await h.close(); }
});

test('AC-B13 automatic refresh never restarts a detail request that is still in flight (review finding 4)', async () => {
  const timers = fakeTimers();
  let gate = null;
  const signals = [];
  const h = await startHost({
    timers, collect, agents: hierarchy,
    detail: async (p, handle, opts) => { signals.push(opts.signal); if (gate) await gate.promise; return detailFixture(p, handle); }
  });
  try {
    await h.view.selectProject('woodland');
    gate = deferred();
    h.click(row(item(h, H.A2)));
    await waitFor(() => h.detailCalls.length === 1);
    for (let i = 0; i < 3; i++) {
      timers.fire(10000);
      await waitFor(() => h.agentCalls.length === 2 + i && h.view.state.inflight === null, { message: `cycle ${i}` });
    }
    assert.equal(h.detailCalls.length, 1, 'no new detail request while one is in flight');
    assert.equal(signals[0].aborted, false, 'the slow request is not aborted');
    gate.resolve();
    gate = null;
    await waitFor(() => h.$('agent-detail').dataset.status === 'ok', { message: 'slow detail lands' });
    timers.fire(10000);
    await waitFor(() => h.detailCalls.length === 2, { message: 'a settled detail follows the next refresh' });
  } finally { await h.close(); }
});

test('AC-B13 automatic refresh pauses while hidden and resumes when visible', async () => {
  const timers = fakeTimers();
  let gate = null;
  const h = await startHost({ timers, collect: async p => { if (gate) await gate.promise; return collect(p); }, agents: hierarchy });
  try {
    h.setVisibility('hidden');
    assert.deepEqual(autoDelays(timers), []);
    assert.equal(h.text('auto-status'), strings.autoRefresh.hidden);
    h.setVisibility('visible');
    assert.deepEqual(autoDelays(timers), [10000]);
    assert.equal(h.text('auto-status'), t('autoRefresh.every', { seconds: 10 }));
    // Hidden while a cycle runs: nothing is re-armed when it settles.
    gate = deferred();
    timers.fire(10000);
    await waitFor(() => h.calls.length === 1);
    h.setVisibility('hidden');
    gate.resolve();
    gate = null;
    await waitFor(() => h.view.state.inflight === null);
    assert.deepEqual(autoDelays(timers), []);
    h.setVisibility('visible');
    assert.deepEqual(autoDelays(timers), [10000]);
    // The toggle turns it off and on.
    h.$('auto-refresh').checked = false;
    h.$('auto-refresh').dispatchEvent(new h.window.Event('change'));
    assert.deepEqual(autoDelays(timers), []);
    assert.equal(h.text('auto-status'), strings.autoRefresh.off);
    await h.view.refresh();
    assert.deepEqual(autoDelays(timers), [], 'a manual refresh does not re-enable it');
    h.$('auto-refresh').checked = true;
    h.$('auto-refresh').dispatchEvent(new h.window.Event('change'));
    assert.deepEqual(autoDelays(timers), [10000]);
  } finally { await h.close(); }
});

test('AC-B13 automatic refresh backs off after errors (20, 40, 80, 120, 120 s) and resets after success', async () => {
  const timers = fakeTimers();
  let failures = 0;
  let monitorFailures = 0;
  const h = await startHost({
    timers,
    collect: async p => { if (monitorFailures > 0) { monitorFailures -= 1; throw new Error('Claude Code did not return valid JSON.'); } return collect(p); },
    agents: async p => { if (failures > 0) { failures -= 1; throw new Error('engine down'); } return hierarchyFixture(p); }
  });
  try {
    timers.fire(2500);
    const cycle = async () => {
      const n = h.agentCalls.length;
      const [delay] = autoDelays(timers);
      assert.equal(timers.fire(delay), 1);
      await waitFor(() => h.agentCalls.length === n + 1 && h.view.state.inflight === null, { message: 'cycle' });
      return autoDelays(timers)[0];
    };
    failures = 5;
    const seen = [];
    for (let i = 0; i < 6; i++) seen.push(await cycle());
    assert.deepEqual(seen, [20000, 40000, 80000, 120000, 120000, 10000]);
    assert.equal(h.text('auto-status'), t('autoRefresh.every', { seconds: 10 }));
    monitorFailures = 1;
    assert.equal(await cycle(), 20000, 'a failed session read also backs off');
    assert.equal(h.text('auto-status'), t('autoRefresh.backoff', { seconds: 20 }));
    assert.equal(await cycle(), 10000);
  } finally { await h.close(); }
});

test('AC-B13 teardown and disconnection clear automatic refresh timers; late cycles re-arm nothing', async () => {
  const timers = fakeTimers();
  const gate = deferred();
  const h = await startHost({ timers, collect: async p => { await gate.promise; return collect(p); }, agents: hierarchy });
  try {
    timers.fire(10000);
    await waitFor(() => h.calls.length === 1);
    await h.bridge.teardownResource({});
    assert.equal(timers.active.size, 0);
    const before = h.window.document.body.innerHTML;
    gate.resolve();
    await tick(40);
    assert.equal(timers.active.size, 0, 'the settled cycle does not re-arm');
    assert.equal(h.window.document.body.innerHTML, before, 'no DOM change after teardown');
    h.setVisibility('visible');
    assert.equal(timers.active.size, 0);
  } finally { await h.close(); }

  const timers2 = fakeTimers();
  const h2 = await startHost({ timers: timers2, collect, agents: hierarchy });
  try {
    await h2.view.selectProject('woodland');
    assert.deepEqual(autoDelays(timers2), [10000]);
    await h2.bridge.close();
    await waitFor(() => h2.$('connection').dataset.state === 'disconnected');
    assert.equal(timers2.active.size, 0);
    h2.setVisibility('hidden');
    h2.setVisibility('visible');
    assert.equal(timers2.active.size, 0, 'visibility changes do not restart it while disconnected');
  } finally { await h2.close(); }
});

test('v1.0 host acceptance: a session launched by a workspace task is marked and links to its task', async () => {
  const ended = { value: 'ended', provenance: 'observed', evidence: 'session-end' };
  const agents = async p => agentsFixture(p, { sessions: [
    sessionNode('S-TTTTTT', 'Session 1', [], { kind: 'unknown', state: ended, origin: 'workspace', task: 'T-RH2B6USX' }),
    sessionNode('S-EEEEEE', 'Session 2', [], { origin: 'external', task: null })
  ] });
  const h = await startHost({ collect, agents });
  try {
    await h.view.selectProject('woodland');
    h.view.selectTab('agents');
    const launched = row(item(h, 'S-TTTTTT'));
    assert.equal(launched.querySelector('[data-origin=workspace]').textContent, strings.sessions.launchedByWorkspace);
    const link = launched.querySelector('[data-action=open-task]');
    assert.equal(link.textContent, t('sessions.task', { handle: 'T-RH2B6USX' }));
    assert.doesNotMatch(launched.textContent, new RegExp(strings.kind.unknown), 'an unknown kind is not shown');
    assert.equal(row(item(h, 'S-EEEEEE')).querySelector('[data-origin], [data-action=open-task]'), null, 'external sessions carry no task mark');
    h.click(link);
    assert.equal(h.$('tab-tasks').getAttribute('aria-selected'), 'true', 'the link opens the task in Tasks');
    // The activity timeline explains itself.
    assert.equal(h.$('activity-legend-summary').textContent, strings.activity.legendSummary);
    assert.equal(h.$('activity-legend').children.length, Object.keys(strings.activity.legend).length);
    assertCleanText(h);
  } finally { await h.close(); }
});
