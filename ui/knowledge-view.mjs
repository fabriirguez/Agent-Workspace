// Knowledge panel (v1.0): the Graphify graph and the Markdown vault of the
// selected project.
//
// Graph: status (state, freshness, counts), the artifact presence reported by
// the session monitor, summary (hubs, communities, kinds, relations, report
// excerpt), search, node detail with neighbors, dependencies and dependents,
// a path finder and an interactive SVG of the current bounded subgraph with a
// keyboard-accessible node list. Refreshing the graph runs Graphify and is
// offered only when the server reports refreshAvailable; it calls the
// app-only workspace_knowledge_refresh after a confirmation.
// Vault: status, search, recent notes, tags and the note view. Note content is
// untrusted and rendered with the safe Markdown renderer; only links that
// resolve inside the vault are followed (as note navigation).
import { strings, t } from '../i18n/en.mjs';
import {
  KNOWLEDGE_REFRESH_TOOL, KNOWLEDGE_TOOL, KnowledgeRefreshOutput, LIMITS, VAULT_TOOL, parseKnowledgeOutput, parseVaultOutput
} from '../shared/knowledge-contract.mjs';
import { chip, fields, fill, formatDateTime, formatShort, h, memo, setText, signature } from './dom.mjs';
import { createGraphView } from './graph.mjs';
import { blocker, createResource, formatBytes, labelOf, parserOf, renderListbox, resourceBlocker, stateCard, wireListbox } from './kit.mjs';
import { renderMarkdown } from './markdown.mjs';

const V = strings.knowledge.view;
const parseRefresh = parserOf(KnowledgeRefreshOutput);
const KNOWLEDGE_FILES = [['graph', 'graph.json'], ['report', 'GRAPH_REPORT.md'], ['viewer', 'graph.html']];
const NODE_LIST_PAGE = 60;

export function createKnowledgePanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const ui = { sub: 'graph', input: null, vaultInput: null, nodesVisible: NODE_LIST_PAGE, refreshing: false, artifacts: null, shown: null };
  const summary = createResource({ describe: ctx.describeError, onChange: () => render() });
  const graph = createResource({ describe: ctx.describeError, onChange: () => render() });
  const vault = createResource({ describe: ctx.describeError, onChange: () => renderVault() });
  const note = createResource({ describe: ctx.describeError, onChange: () => renderVault() });
  const memos = { status: memo(), summary: memo(), graph: memo(), list: memo(), detail: memo(), vaultStatus: memo(), vaultList: memo(), note: memo() };
  const focusOf = input => (input && (input.view === 'node' || input.view === 'dependencies' || input.view === 'dependents') ? input.node : null);
  const view = createGraphView({ doc, on, container: el('kn-canvas'), labels: { graph: V.graph.label }, onSelect: id => focusNode(id) });

  function fillStaticText() {
    const S = V;
    const map = {
      'kn-tab-graph': S.tabs.graph, 'kn-tab-vault': S.tabs.vault, 'knowledge-heading': strings.knowledge.heading, 'knowledge-body': strings.knowledge.body,
      'kn-query-label': S.search, 'kn-search': S.searchButton, 'kn-summary-btn': S.showSummary, 'kn-from-label': S.path.from, 'kn-to-label': S.path.to,
      'kn-path': S.path.find, 'kn-zoom-in': S.graph.zoomIn, 'kn-zoom-out': S.graph.zoomOut, 'kn-zoom-reset': S.graph.reset, 'kn-graph-hint': S.graph.hint,
      'kn-path-hint': S.path.hint, 'vault-query-label': S.vault.search, 'vault-search': S.searchButton, 'vault-recent': S.vault.recent,
      'vault-tags': S.vault.tags, 'vault-note-close': strings.detail.close, 'kn-nodes-heading': S.graph.nodesHeading
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('kn-query').setAttribute('placeholder', S.searchPlaceholder);
    el('kn-from').setAttribute('placeholder', S.path.placeholder);
    el('kn-to').setAttribute('placeholder', S.path.placeholder);
    el('vault-query').setAttribute('placeholder', S.vault.searchPlaceholder);
    el('kn-tabs').setAttribute('aria-label', S.tabs.label);
    selectSub(ui.sub, { load: false });
    renderArtifacts();
    render();
  }

  // ---- Loading --------------------------------------------------------------------

  function loadSummary() {
    if (!ctx.has(KNOWLEDGE_TOOL)) return;
    const project = ctx.project();
    const input = { project, view: 'summary' };
    summary.load(signature(input), signal => ctx.read(KNOWLEDGE_TOOL, input, parseKnowledgeOutput, signal, project));
  }

  /** Loads one graph view: search, node, path, dependencies, dependents, hubs or community. */
  function loadGraph(input) {
    if (!ctx.has(KNOWLEDGE_TOOL)) return;
    const project = ctx.project();
    const full = { project, ...input };
    ui.input = full;
    ui.nodesVisible = NODE_LIST_PAGE;
    graph.load(signature(full), signal => ctx.read(KNOWLEDGE_TOOL, full, parseKnowledgeOutput, signal, project));
  }

  const focusNode = id => loadGraph({ view: 'node', node: id, depth: 1, limit: LIMITS.nodesMax });

  function loadVault(input) {
    if (!ctx.has(VAULT_TOOL)) return;
    const project = ctx.project();
    const full = { project, ...input };
    ui.vaultInput = input;
    vault.load(signature(full), signal => ctx.read(VAULT_TOOL, full, parseVaultOutput, signal, project));
  }

  function openNote(path) {
    if (!ctx.has(VAULT_TOOL)) return;
    const project = ctx.project();
    const input = { project, view: 'note', note: path };
    note.load(signature(input), signal => ctx.read(VAULT_TOOL, input, parseVaultOutput, signal, project).then(data => {
      if (data.note && data.note.path !== path) throw new ctx.ViewError(strings.status.mismatchedResult);
      return data;
    }));
    el('vault-note-title').focus();
  }

  // ---- Graph status and artifacts -------------------------------------------------------

  /** The newest graph status of any knowledge response. */
  function latestStatus() {
    const a = summary.state.status === 'ok' ? summary.state.data : null;
    const b = graph.state.status === 'ok' ? graph.state.data : null;
    if (!a) return b?.graph ?? null;
    if (!b) return a.graph;
    return Date.parse(b.observedAt) >= Date.parse(a.observedAt) ? b.graph : a.graph;
  }

  function renderArtifacts() {
    const container = el('knowledge');
    if (!ui.artifacts) { container.textContent = strings.knowledge.empty; return; }
    fill(container, KNOWLEDGE_FILES.map(([key, file]) => {
      const v = ui.artifacts[key];
      return h(doc, 'div', { class: 'knowledge-row' }, h(doc, 'code', { text: file }),
        h(doc, 'span', { text: v === true ? strings.knowledge.detected : v === false ? strings.knowledge.notDetected : strings.knowledge.notVerified }));
    }));
  }

  function renderStatus() {
    const status = latestStatus();
    const canRefresh = Boolean(status?.refreshAvailable) && ctx.has(KNOWLEDGE_REFRESH_TOOL);
    memos.status(signature([status, canRefresh, ui.refreshing, summary.state.status, summary.state.error]), () => {
      const container = el('kn-status');
      if (!status) {
        const empty = resourceBlocker(summary.state);
        fill(container, empty ? stateCard(doc, empty) : null);
        return;
      }
      const G = V.status;
      fill(container,
        h(doc, 'div', { class: 'row-main' },
          h(doc, 'strong', { text: G.heading }),
          chip(doc, labelOf(G.state, status.state), { graph: status.state }),
          status.state === 'available' ? chip(doc, status.stale ? G.stale : G.fresh, { stale: String(status.stale) }, status.stale ? 'warn' : 'ok') : null),
        status.state !== 'available' ? h(doc, 'p', { class: 'note', dataset: { note: status.state }, text: labelOf(G.notes, status.state) }) : null,
        fields(doc, [
          [G.builtAt, status.builtAt ? formatDateTime(status.builtAt) : G.unknown],
          [G.age, status.ageHours === null ? G.unknown : t('knowledge.view.status.ageHours', { hours: status.ageHours.toFixed(1) })],
          [G.counts, t('knowledge.view.status.countsValue', { nodes: status.nodes, edges: status.edges, communities: status.communities })],
          [G.version, status.version ?? G.unknown]
        ]),
        canRefresh
          ? h(doc, 'button', { type: 'button', class: 'primary', disabled: ui.refreshing, dataset: { action: 'refresh-graph' }, text: ui.refreshing ? G.refreshing : G.refresh })
          : h(doc, 'p', { class: 'sub', dataset: { note: 'refresh-unavailable' }, text: G.refreshUnavailable }));
    });
  }

  async function refreshGraph() {
    const project = ctx.project();
    const ok = await ctx.confirm({ title: V.status.refreshTitle, body: V.status.refreshBody, confirmLabel: V.status.refresh });
    if (!ok || ctx.disposed() || ui.refreshing) return;
    ui.refreshing = true;
    renderStatus();
    try {
      const data = await ctx.read(KNOWLEDGE_REFRESH_TOOL, { project }, parseRefresh, undefined, project);
      if (ctx.disposed()) return;
      const state = data.refresh.state;
      ctx.message(labelOf(V.status.refreshResult, state), state === 'completed' ? 'ok' : 'error');
    } catch (e) {
      if (!ctx.disposed()) ctx.message(ctx.describeError(e), 'error');
    } finally {
      if (!ctx.disposed()) {
        ui.refreshing = false;
        loadSummary();
        if (ui.input) loadGraph({ ...ui.input });
      }
    }
  }

  // ---- Summary ----------------------------------------------------------------------------

  function renderSummary() {
    const state = summary.state;
    memos.summary(signature([state.status, state.error, state.data?.summary]), () => {
      const container = el('kn-summary');
      const s = state.status === 'ok' ? state.data.summary : null;
      if (!s) { fill(container); return; }
      const S = V.summary;
      const counts = record => Object.entries(record).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => chip(doc, t('knowledge.view.summary.count', { name: k, count: n })));
      fill(container,
        h(doc, 'h3', { text: S.hubs }),
        s.hubs.length ? h(doc, 'ul', { class: 'plain' }, s.hubs.map(node => h(doc, 'li', {}, nodeButton(node)))) : h(doc, 'p', { text: S.none }),
        h(doc, 'h3', { text: S.communities }),
        s.communities.length ? h(doc, 'div', { class: 'chips' }, s.communities.map(c => h(doc, 'button', { type: 'button', class: 'chip-button', dataset: { action: 'community', community: c.id },
          text: t('knowledge.view.summary.community', { label: c.label ?? t('knowledge.view.summary.communityId', { id: c.id }), size: c.size }) }))) : h(doc, 'p', { text: S.none }),
        h(doc, 'h3', { text: S.kinds }), h(doc, 'div', { class: 'chips' }, counts(s.kinds)),
        h(doc, 'h3', { text: S.relations }), h(doc, 'div', { class: 'chips' }, counts(s.relations)),
        h(doc, 'h3', { text: S.report }),
        s.report ? h(doc, 'div', { class: 'md scroll', dataset: { md: 'graph-report' } }, renderMarkdown(doc, s.report)) : h(doc, 'p', { text: S.noReport }));
    });
  }

  const nodeButton = node => h(doc, 'button', { type: 'button', class: 'link', dataset: { action: 'focus-node', node: node.id } },
    h(doc, 'strong', { text: node.label }),
    node.kind ? chip(doc, node.kind, { kind: node.kind }) : null,
    h(doc, 'span', { class: 'sub', text: t('knowledge.view.node.degree', { degree: node.degree }) }));

  // ---- Graph view and node detail ------------------------------------------------------------

  function viewTitle(input, data) {
    const label = id => data.nodes.find(n => n.id === id)?.label ?? id;
    switch (input.view) {
      case 'search': return t('knowledge.view.views.search', { query: input.query, count: data.nodes.length });
      case 'node': return t('knowledge.view.views.node', { label: label(input.node), count: data.nodes.length });
      case 'dependencies': return t('knowledge.view.views.dependencies', { label: label(input.node), count: data.nodes.length });
      case 'dependents': return t('knowledge.view.views.dependents', { label: label(input.node), count: data.nodes.length });
      case 'path': return data.path ? t('knowledge.view.views.path', { steps: data.path.length }) : V.views.noPath;
      case 'community': return t('knowledge.view.views.community', { id: input.query, count: data.nodes.length });
      case 'hubs': return t('knowledge.view.views.hubs', { count: data.nodes.length });
      default: return '';
    }
  }

  function renderGraph() {
    const state = graph.state;
    const shownKey = signature([state.status, state.error, state.data]);
    memos.graph(shownKey, () => {
      const canvas = el('kn-canvas');
      ui.shown = null;
      if (state.status === 'idle') {
        view.clear();
        fill(canvas, stateCard(doc, ['idle', V.graph.idleTitle, V.graph.idleBody]));
        fill(el('kn-nodes'));
        setText(el('kn-view-title'), '');
        el('kn-graph-tools').hidden = true;
        return;
      }
      const empty = resourceBlocker(state);
      if (empty) {
        view.clear();
        fill(canvas, stateCard(doc, empty));
        fill(el('kn-nodes'));
        setText(el('kn-view-title'), '');
        el('kn-graph-tools').hidden = true;
        return;
      }
      const data = state.data;
      const input = ui.input;
      setText(el('kn-view-title'), data.truncated ? t('knowledge.view.graph.titleBounded', { title: viewTitle(input, data) }) : viewTitle(input, data));
      if (!data.nodes.length) {
        view.clear();
        fill(canvas, stateCard(doc, ['no-nodes', V.graph.noNodesTitle, data.graph.state === 'available' ? V.graph.noNodesBody : labelOf(V.status.notes, data.graph.state)]));
        fill(el('kn-nodes'));
        el('kn-graph-tools').hidden = true;
        return;
      }
      el('kn-graph-tools').hidden = false;
      ui.shown = view.render({ nodes: data.nodes, edges: data.edges, focus: focusOf(input), path: data.path ?? [] });
    });
    // The node list pages independently, so paging never redraws the SVG.
    memos.list(signature([shownKey, ui.nodesVisible]), () => {
      if (state.status !== 'ok' || !state.data.nodes.length || !ui.shown) return;
      const data = state.data;
      const focus = focusOf(ui.input);
      const list = data.path ? data.path.map(id => data.nodes.find(n => n.id === id)).filter(Boolean) : ui.shown.nodes;
      renderListbox(doc, el('kn-nodes'), {
        label: V.graph.nodesHeading,
        selected: focus,
        items: list.slice(0, ui.nodesVisible).map((node, i) => ({
          key: node.id,
          dataset: { community: node.community },
          children: [
            data.path ? h(doc, 'span', { class: 'step', text: String(i + 1) }) : null,
            h(doc, 'strong', { class: 'name', text: node.label }),
            node.kind ? chip(doc, node.kind, { kind: node.kind }) : null,
            h(doc, 'span', { class: 'sub', text: t('knowledge.view.node.degree', { degree: node.degree }) })
          ]
        })),
        after: [
          list.length > ui.nodesVisible ? h(doc, 'button', { type: 'button', dataset: { action: 'more-nodes' }, text: strings.shell.actions.more }) : null,
          data.truncated ? h(doc, 'p', { class: 'note', text: V.graph.truncated }) : null
        ]
      });
    });
    renderNodeDetail();
  }

  function renderNodeDetail() {
    const state = graph.state;
    const input = ui.input;
    memos.detail(signature([state.status, state.data, input]), () => {
      const container = el('kn-detail');
      if (state.status !== 'ok' || input?.view !== 'node') { fill(container); return; }
      const data = state.data;
      const node = data.nodes.find(n => n.id === input.node);
      if (!node) { fill(container, h(doc, 'p', { class: 'note', dataset: { empty: 'node-not-found' }, text: V.node.notFound })); return; }
      const N = V.node;
      const byId = new Map(data.nodes.map(n => [n.id, n]));
      const outgoing = data.edges.filter(e => e.source === node.id && byId.has(e.target));
      const incoming = data.edges.filter(e => e.target === node.id && byId.has(e.source));
      const edgeList = (edges, other) => (edges.length
        ? h(doc, 'ul', { class: 'plain neighbors' }, edges.slice(0, 100).map(e => h(doc, 'li', {}, h(doc, 'code', { class: 'type', text: e.relation }), nodeButton(byId.get(other(e))),
          e.confidence ? chip(doc, e.confidence, { confidence: e.confidence }) : null)))
        : h(doc, 'p', { class: 'sub', text: N.noNeighbors }));
      fill(container, h(doc, 'section', { class: 'card', dataset: { node: node.id } },
        h(doc, 'h3', { text: node.label }),
        fields(doc, [
          [N.id, h(doc, 'code', { text: node.id })],
          [N.kind, node.kind ?? N.unknown],
          [N.file, node.file ? h(doc, 'code', { text: node.location ? t('tasks.view.evidence.location', { file: node.file, lines: node.location }) : node.file }) : N.unknown],
          [N.community, node.community === null ? N.unknown : String(node.community)],
          [N.degreeLabel, String(node.degree)]
        ]),
        h(doc, 'div', { class: 'actions' },
          h(doc, 'button', { type: 'button', dataset: { action: 'dependencies', node: node.id }, text: N.dependencies }),
          h(doc, 'button', { type: 'button', dataset: { action: 'dependents', node: node.id }, text: N.dependents }),
          h(doc, 'button', { type: 'button', dataset: { action: 'path-from', node: node.id }, text: N.pathFrom }),
          h(doc, 'button', { type: 'button', dataset: { action: 'path-to', node: node.id }, text: N.pathTo })),
        h(doc, 'h4', { text: N.outgoing }), edgeList(outgoing, e => e.target),
        h(doc, 'h4', { text: N.incoming }), edgeList(incoming, e => e.source)));
    });
  }

  // ---- Vault ----------------------------------------------------------------------------------

  function resolver(n) {
    const links = n.links;
    const strip = p => p.replace(/\.md$/i, '').toLowerCase();
    return target => {
      const clean = target.split('#')[0].trim();
      if (!clean) return null;
      const want = strip(clean.replace(/^\.\//, ''));
      return links.find(l => strip(l) === want) ?? links.find(l => strip(l).split('/').pop() === want.split('/').pop()) ?? null;
    };
  }

  function renderVault() {
    const blocked = blocker(ctx, [VAULT_TOOL], strings.shell.features.vault);
    fill(el('kn-vault-blocker'), blocked ? stateCard(doc, blocked) : null);
    el('kn-vault-main').hidden = Boolean(blocked);
    if (blocked) return;
    const state = vault.state;
    const status = state.status === 'ok' ? state.data.vault : note.state.status === 'ok' ? note.state.data.vault : null;
    memos.vaultStatus(signature([status, state.status, state.error]), () => {
      const container = el('vault-status');
      if (!status) { const empty = resourceBlocker(state); fill(container, empty ? stateCard(doc, empty) : null); return; }
      const S = V.vault;
      fill(container,
        h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { text: S.heading }), chip(doc, labelOf(S.state, status.state), { vault: status.state }),
          status.writable ? chip(doc, S.writable, { writable: 'true' }) : null),
        status.state !== 'available' ? h(doc, 'p', { class: 'note', dataset: { note: status.state }, text: labelOf(S.notes, status.state) }) : null,
        fields(doc, [[S.noteCount, String(status.notes)], [S.indexedAt, status.indexedAt ? formatDateTime(status.indexedAt) : S.never]]),
        status.truncated ? h(doc, 'p', { class: 'note', text: S.truncated }) : null);
      const usable = status.state === 'available';
      for (const id of ['vault-query', 'vault-search', 'vault-recent', 'vault-tags']) el(id).disabled = !usable;
    });
    memos.vaultList(signature([state.status, state.error, state.data?.view, state.data?.notes, state.data?.tags, note.state.key]), () => {
      const container = el('vault-list');
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); setText(el('vault-view-title'), ''); return; }
      const data = state.data;
      setText(el('vault-view-title'), t(`knowledge.view.vault.views.${data.view}`, { count: data.notes.length }));
      if (data.view === 'tags' && data.tags) {
        const tags = Object.entries(data.tags).sort((a, b) => b[1] - a[1]);
        fill(container, tags.length
          ? h(doc, 'div', { class: 'chips', dataset: { list: 'tags' } }, tags.map(([tag, n]) => h(doc, 'button', { type: 'button', class: 'chip-button', dataset: { action: 'tag', tag }, text: t('knowledge.view.summary.count', { name: tag, count: n }) })))
          : stateCard(doc, ['no-tags', V.vault.noTags, '']));
        return;
      }
      if (!data.notes.length) { fill(container, stateCard(doc, ['no-notes', V.vault.noNotes, ''])); return; }
      const open = note.state.data?.note?.path ?? null;
      renderListbox(doc, container, {
        label: V.vault.notesLabel,
        selected: open,
        items: data.notes.map(n => ({
          key: n.path,
          children: [
            h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { class: 'name', text: n.title }), h(doc, 'code', { class: 'handle', text: n.path })),
            n.snippet ? h(doc, 'span', { class: 'sub snippet', text: n.snippet }) : null,
            h(doc, 'span', { class: 'chips' }, n.tags.slice(0, 6).map(tag => chip(doc, tag, { tag })), h(doc, 'span', { class: 'sub', text: formatShort(n.modifiedAt) }))
          ]
        }))
      });
    });
    renderNote();
  }

  function renderNote() {
    const state = note.state;
    memos.note(signature([state.status, state.error, state.data?.note]), () => {
      const article = el('vault-note');
      const body = el('vault-note-body');
      if (state.status === 'idle') { article.hidden = true; el('vault-layout').classList.remove('has-detail'); fill(body); return; }
      article.hidden = false;
      el('vault-layout').classList.add('has-detail');
      const empty = resourceBlocker(state);
      if (empty) { setText(el('vault-note-title'), ''); fill(body, stateCard(doc, empty)); return; }
      const n = state.data.note;
      if (!n) { setText(el('vault-note-title'), ''); fill(body, stateCard(doc, ['not-found', V.vault.noteNotFound, ''])); return; }
      setText(el('vault-note-title'), n.title);
      const S = V.vault;
      const linkButtons = paths => (paths.length
        ? h(doc, 'ul', { class: 'plain' }, paths.slice(0, 100).map(p => h(doc, 'li', {}, h(doc, 'button', { type: 'button', class: 'link-inline', dataset: { action: 'open-note', note: p }, text: p }))))
        : h(doc, 'p', { class: 'sub', text: S.none }));
      fill(body,
        fields(doc, [
          [S.path, h(doc, 'code', { text: n.path })],
          [S.modified, formatDateTime(n.modifiedAt)],
          [S.size, formatBytes(n.bytes)],
          [S.tagsLabel, n.tags.length ? h(doc, 'span', { class: 'chips' }, n.tags.map(tag => chip(doc, tag, { tag }))) : S.none]
        ]),
        Object.keys(n.frontmatter).length ? h(doc, 'details', { class: 'preview' }, h(doc, 'summary', { text: S.frontmatter }),
          fields(doc, Object.entries(n.frontmatter).map(([k, v]) => [k, v]))) : null,
        n.truncated ? h(doc, 'p', { class: 'note', text: S.noteTruncated }) : null,
        h(doc, 'div', { class: 'md note-content', dataset: { md: 'note' } }, renderMarkdown(doc, n.content, { resolveLink: resolver(n) })),
        h(doc, 'h4', { text: S.links }), linkButtons(n.links),
        h(doc, 'h4', { text: S.backlinks }), linkButtons(n.backlinks));
    });
  }

  // ---- Panel -----------------------------------------------------------------------------------

  function selectSub(name, { focus = false, load = true } = {}) {
    ui.sub = name;
    for (const b of el('kn-tabs').querySelectorAll('[role=tab]')) {
      const active = b.dataset.subtab === name;
      b.setAttribute('aria-selected', String(active));
      b.tabIndex = active ? 0 : -1;
      el(b.getAttribute('aria-controls')).hidden = !active;
      if (active && focus) b.focus();
    }
    if (load) activate();
  }

  function render() {
    const blocked = blocker(ctx, [KNOWLEDGE_TOOL], strings.shell.features.knowledge);
    fill(el('kn-graph-blocker'), blocked ? stateCard(doc, blocked) : null);
    el('kn-graph-main').hidden = Boolean(blocked);
    if (!blocked) {
      renderStatus();
      renderSummary();
      renderGraph();
    } else {
      memos.status.reset();
      fill(el('kn-status'));
    }
    renderVault();
  }

  function activate() {
    if (ui.sub === 'graph' && summary.state.status === 'idle') loadSummary();
    if (ui.sub === 'vault' && vault.state.status === 'idle') loadVault({ view: 'summary' });
  }

  on(el('kn-tabs'), 'click', event => { const b = event.target.closest?.('[role=tab]'); if (b) selectSub(b.dataset.subtab); });
  on(el('kn-tabs'), 'keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    selectSub(ui.sub === 'graph' ? 'vault' : 'graph', { focus: true });
  });
  on(el('kn-search-form'), 'submit', event => {
    event.preventDefault();
    const query = el('kn-query').value.trim();
    if (query) loadGraph({ view: 'search', query: query.slice(0, LIMITS.queryMax), limit: LIMITS.nodesMax });
  });
  on(el('kn-summary-btn'), 'click', () => loadGraph({ view: 'hubs', limit: 50 }));
  on(el('kn-path-form'), 'submit', event => {
    event.preventDefault();
    const from = el('kn-from').value.trim();
    const to = el('kn-to').value.trim();
    if (from && to) loadGraph({ view: 'path', node: from, target: to });
  });
  for (const [id, fn] of [['kn-zoom-in', 'zoomIn'], ['kn-zoom-out', 'zoomOut'], ['kn-zoom-reset', 'reset']]) on(el(id), 'click', () => view[fn]());
  wireListbox(on, el('kn-nodes'), id => focusNode(id));
  on(el('kn-nodes'), 'click', event => { if (event.target.closest?.('[data-action=more-nodes]')) { ui.nodesVisible += NODE_LIST_PAGE; renderGraph(); } });
  on(el('view-knowledge'), 'click', event => {
    const target = event.target.closest?.('[data-action]');
    if (!target || !el('kn-graph').contains(target)) return;
    const { action, node: id } = target.dataset;
    if (action === 'refresh-graph') refreshGraph();
    else if (action === 'focus-node') focusNode(id);
    else if (action === 'community') loadGraph({ view: 'community', query: target.dataset.community, limit: LIMITS.nodesMax });
    else if (action === 'dependencies' || action === 'dependents') loadGraph({ view: action, node: id, depth: 2, limit: LIMITS.nodesMax });
    else if (action === 'path-from') { el('kn-from').value = id; el('kn-to').focus(); }
    else if (action === 'path-to') { el('kn-to').value = id; el('kn-from').focus(); }
  });
  on(el('vault-search-form'), 'submit', event => {
    event.preventDefault();
    const query = el('vault-query').value.trim();
    if (query) loadVault({ view: 'search', query: query.slice(0, LIMITS.queryMax) });
  });
  on(el('vault-recent'), 'click', () => loadVault({ view: 'recent' }));
  on(el('vault-tags'), 'click', () => loadVault({ view: 'tags' }));
  wireListbox(on, el('vault-list'), path => openNote(path));
  on(el('vault-list'), 'click', event => {
    const tag = event.target.closest?.('[data-action=tag]')?.dataset.tag;
    if (tag) { el('vault-query').value = `#${tag}`; loadVault({ view: 'search', query: `#${tag}` }); }
  });
  on(el('vault-note'), 'click', event => {
    const target = event.target.closest?.('[data-action=open-note]');
    if (target) openNote(target.dataset.note);
  });
  const closeNote = () => {
    const path = note.state.data?.note?.path;
    note.reset();
    [...el('vault-list').querySelectorAll('[role=option]')].find(o => o.dataset.key === path)?.focus();
  };
  on(el('vault-note-close'), 'click', closeNote);
  on(el('vault-note'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeNote(); } });

  return {
    fillStaticText,
    render,
    activate,
    /** Graphify artifact presence from the session monitor (null clears it). */
    setArtifacts(knowledge) { ui.artifacts = knowledge; renderArtifacts(); },
    refresh() {
      if (ui.sub === 'graph') { loadSummary(); if (ui.input) loadGraph({ ...ui.input }); }
      else if (ui.vaultInput) loadVault(ui.vaultInput);
    },
    reset() {
      ui.input = null;
      ui.shown = null;
      ui.vaultInput = null;
      for (const r of [summary, graph, vault, note]) r.reset();
      view.clear();
      for (const m of Object.values(memos)) m.reset();
      render();
    },
    dispose() { for (const r of [summary, graph, vault, note]) r.abort(); }
  };
}
