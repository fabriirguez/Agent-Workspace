// Memory panel (v1.0): search and type filters, approved records with their
// detail, pending proposals, owner edits and the context preview.
//
// Records and proposals come from workspace_memory (the controller keeps the
// read current in the refresh cycle with this panel's filters). Every change
// goes through the app-only workspace_memory_write tool and only after the
// owner confirms it in the dialog; deleting is styled as destructive.
// Bodies are untrusted text rendered with the safe Markdown renderer.
import { strings, t } from '../i18n/en.mjs';
import { CONTEXT_TOOL, LIMITS, MEMORY_TOOL, MEMORY_TYPES, MEMORY_WRITE_TOOL, MemoryWriteInput, MemoryWriteOutput, parseContextOutput } from '../shared/memory-contract.mjs';
import { chip, fields, fill, fillSelect, formatDateTime, formatShort, h, memo, setText, signature } from './dom.mjs';
import { blocker, createResource, formatBytes, labelOf, pager, parserOf, renderListbox, resourceBlocker, stateCard, wireListbox } from './kit.mjs';
import { renderMarkdown } from './markdown.mjs';

export const MEMORY_PAGE = 30;
const V = strings.memory.view;
const parseWrite = parserOf(MemoryWriteOutput);

export function createMemoryPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const ui = { filters: { query: '', type: 'all', includeArchived: false }, selected: null, page: pager(MEMORY_PAGE), acting: false, form: null };
  const listMemo = memo();
  const pendingMemo = memo();
  const detailMemo = memo();
  const contextMemo = memo();
  const context = createResource({ describe: ctx.describeError, onChange: () => renderContext() });

  const res = () => ctx.resources.memory;
  const data = () => (res().state.status === 'ok' ? res().state.data : null);
  const typeLabel = type => labelOf(V.type, type);

  function fillStaticText() {
    const S = V;
    const map = {
      'mem-query-label': S.search, 'mem-type-label': S.filterType, 'mem-archived-label': S.includeArchived, 'mem-search': S.searchButton,
      'mem-add': S.add, 'mem-pending-heading': S.pendingHeading, 'mem-records-heading': S.recordsHeading, 'mem-detail-close': strings.detail.close,
      'mem-more': strings.shell.actions.more, 'mem-context-heading': S.context.heading, 'mem-purpose-label': S.context.purpose,
      'mem-context-run': S.context.run, 'mf-type-label': S.form.type, 'mf-title-label': S.form.title, 'mf-body-label': S.form.body,
      'mf-tags-label': S.form.tags, 'mf-cancel': strings.shell.dialog.cancel, 'mem-context-hint': S.context.hint
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('mem-query').setAttribute('placeholder', S.searchPlaceholder);
    el('mf-tags').setAttribute('placeholder', S.form.tagsPlaceholder);
    el('mem-purpose').setAttribute('placeholder', S.context.purposePlaceholder);
    fillSelect(doc, el('mem-type'), [['all', S.allTypes], ...MEMORY_TYPES.map(x => [x, S.type[x]])]);
    fillSelect(doc, el('mf-type'), MEMORY_TYPES.map(x => [x, S.type[x]]), 'decision');
    render();
  }

  /** Arguments of the memory read for `project` with the current filters. */
  function args(project) {
    const out = { project, includeArchived: ui.filters.includeArchived, limit: LIMITS.listMax };
    if (ui.filters.query.trim()) out.query = ui.filters.query.trim();
    if (ui.filters.type !== 'all') out.type = ui.filters.type;
    return out;
  }

  // ---- Rendering ------------------------------------------------------------------

  function renderBlocked() {
    const blocked = blocker(ctx, [MEMORY_TOOL], strings.shell.features.memory);
    fill(el('mem-blocker'), blocked ? stateCard(doc, blocked) : null);
    el('mem-main').hidden = Boolean(blocked) || ui.form !== null;
    el('mem-add').hidden = !ctx.has(MEMORY_WRITE_TOOL);
    el('mem-context-section').hidden = !ctx.has(CONTEXT_TOOL);
    return blocked;
  }

  function renderTotals() {
    const d = data();
    fill(el('mem-totals'), d ? [
      ...MEMORY_TYPES.filter(x => (d.totals[x] ?? 0) > 0).map(x => chip(doc, t('memory.view.typeCount', { type: typeLabel(x), count: d.totals[x] }), { type: x })),
      h(doc, 'span', { class: 'sub', text: t('memory.view.retention', { days: d.retentionDays }) })
    ] : null);
  }

  function renderPending() {
    const d = data();
    const writable = ctx.has(MEMORY_WRITE_TOOL);
    pendingMemo(signature([res().state.status, d?.pending, writable, ui.acting]), () => {
      const container = el('mem-pending');
      if (!d) { fill(container); return; }
      if (!d.pending.length) { fill(container, h(doc, 'p', { dataset: { empty: 'no-proposals' }, text: V.pendingEmpty })); return; }
      fill(container, h(doc, 'ul', { class: 'plain proposals' }, d.pending.map(p => h(doc, 'li', { class: 'card proposal', dataset: { proposal: p.id } },
        h(doc, 'div', { class: 'row-main' }, chip(doc, typeLabel(p.type), { type: p.type }), h(doc, 'strong', { text: p.title }), h(doc, 'code', { class: 'handle', text: p.id })),
        h(doc, 'div', { class: 'md clamp' }, renderMarkdown(doc, p.body)),
        h(doc, 'p', { class: 'sub', text: p.source.task ? t('memory.view.proposedByTask', { task: p.source.task, time: formatShort(p.createdAt) }) : t('memory.view.proposedBy', { source: labelOf(V.source, p.source.kind), time: formatShort(p.createdAt) }) }),
        p.tags.length ? h(doc, 'span', { class: 'chips' }, p.tags.map(tag => chip(doc, tag, { tag }))) : null,
        p.duplicateOf ? h(doc, 'p', { class: 'note warn', text: t('memory.view.duplicateOf', { id: p.duplicateOf }) }) : null,
        writable ? h(doc, 'div', { class: 'actions' },
          h(doc, 'button', { type: 'button', class: 'primary', disabled: ui.acting, dataset: { action: 'approve', proposal: p.id }, text: V.actions.approve }),
          h(doc, 'button', { type: 'button', class: 'danger', disabled: ui.acting, dataset: { action: 'reject', proposal: p.id }, text: V.actions.reject })) : null))));
    });
  }

  function renderList() {
    const state = res().state;
    listMemo(signature([state.status, state.error, state.data?.records, state.data?.truncated, ui.selected, ui.page.visible]), () => {
      const container = el('mem-list');
      el('mem-more').hidden = true;
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); setText(el('mem-count'), ''); return; }
      const records = state.data.records;
      if (!records.length) {
        const filtered = ui.filters.query.trim() || ui.filters.type !== 'all';
        fill(container, stateCard(doc, filtered ? ['filtered', V.empty.filteredTitle, V.empty.filteredBody] : ['no-records', V.empty.title, V.empty.body]));
        setText(el('mem-count'), '');
        return;
      }
      const shown = records.slice(0, ui.page.visible);
      renderListbox(doc, container, {
        label: V.recordsHeading,
        selected: ui.selected,
        items: shown.map(r => ({
          key: r.id,
          dataset: { status: r.status, type: r.type },
          children: [
            h(doc, 'div', { class: 'row-main' }, h(doc, 'strong', { class: 'name', text: r.title }), h(doc, 'code', { class: 'handle', text: r.id })),
            h(doc, 'span', { class: 'chips' }, chip(doc, typeLabel(r.type), { type: r.type }),
              r.status === 'archived' ? chip(doc, V.status.archived, { status: 'archived' }, 'warn') : null,
              r.tags.map(tag => chip(doc, tag, { tag }))),
            h(doc, 'span', { class: 'sub', text: t('memory.view.updatedAt', { time: formatShort(r.updatedAt) }) })
          ]
        })),
        after: state.data.truncated ? h(doc, 'p', { class: 'note', text: V.truncated }) : null
      });
      el('mem-more').hidden = records.length <= shown.length;
      setText(el('mem-count'), t('memory.view.count', { count: records.length }));
    });
  }

  function selectedRecord() {
    return data()?.records.find(r => r.id === ui.selected) ?? null;
  }

  function renderDetail() {
    const record = selectedRecord();
    const writable = ctx.has(MEMORY_WRITE_TOOL);
    detailMemo(signature([record, writable, ui.acting]), () => {
      const aside = el('mem-detail');
      if (!record) {
        aside.hidden = true;
        el('mem-layout').classList.remove('has-detail');
        fill(el('mem-detail-body'));
        fill(el('mem-detail-actions'));
        return;
      }
      aside.hidden = false;
      aside.dataset.record = record.id;
      el('mem-layout').classList.add('has-detail');
      setText(el('mem-detail-title'), record.title);
      const A = V.actions;
      const button = (action, text, cls = null) => h(doc, 'button', { type: 'button', class: cls, disabled: ui.acting, dataset: { action }, text });
      fill(el('mem-detail-actions'), writable ? [
        button('edit', A.edit),
        record.status === 'active' ? button('archive', A.archive) : button('restore', A.restore),
        button('delete', A.delete, 'danger')
      ] : null);
      const F = V.fields;
      fill(el('mem-detail-body'),
        fields(doc, [
          [F.id, h(doc, 'code', { text: record.id })],
          [F.type, typeLabel(record.type)],
          [F.status, labelOf(V.status, record.status)],
          [F.source, record.source.task ? t('memory.view.sourceWithTask', { source: labelOf(V.source, record.source.kind), task: record.source.task }) : labelOf(V.source, record.source.kind)],
          [F.tags, record.tags.length ? h(doc, 'span', { class: 'chips' }, record.tags.map(tag => chip(doc, tag, { tag }))) : V.noTags],
          [F.created, formatDateTime(record.createdAt)],
          [F.updated, formatDateTime(record.updatedAt)]
        ]),
        h(doc, 'div', { class: 'md' }, renderMarkdown(doc, record.body)));
    });
  }

  function renderContext() {
    const state = context.state;
    contextMemo(signature([state.status, state.error, state.data]), () => {
      const container = el('mem-context');
      if (state.status === 'idle') { fill(container); return; }
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const c = state.data.context;
      fill(container, h(doc, 'div', { class: 'card' },
        h(doc, 'p', { class: 'sub', text: t('memory.view.context.summary', { size: formatBytes(c.bytes), sources: c.sources.length }) }),
        c.truncated ? h(doc, 'p', { class: 'note', text: V.context.truncated }) : null,
        c.sources.length ? h(doc, 'ul', { class: 'chips plain-row' }, c.sources.slice(0, 50).map(src => h(doc, 'li', {}, chip(doc, t('memory.view.context.source', { kind: labelOf(V.context.kind, src.kind), ref: src.ref }), { source: src.kind })))) : null,
        c.markdown ? h(doc, 'div', { class: 'md scroll' }, renderMarkdown(doc, c.markdown)) : h(doc, 'p', { text: V.context.empty })));
    });
  }

  function render() {
    const blocked = renderBlocked();
    if (blocked) return;
    renderTotals();
    renderPending();
    renderList();
    renderDetail();
    renderContext();
  }

  // ---- Actions --------------------------------------------------------------------

  async function write(input, { title, body, label, tone = 'normal', done, focusId = null }) {
    if (ui.acting) return false;
    const ok = await ctx.confirm({ title, body, confirmLabel: label, tone });
    if (!ok || ctx.disposed()) return false;
    ui.acting = true;
    render();
    let success = false;
    try {
      await ctx.read(MEMORY_WRITE_TOOL, input, parseWrite, undefined, input.project);
      if (ctx.disposed()) return false;
      ctx.message(done, 'ok');
      success = true;
      if (focusId) el(focusId).focus();
    } catch (e) {
      if (ctx.disposed()) return false;
      const message = ctx.describeError(e);
      if (ui.form) setText(el('mf-error'), message);
      ctx.message(message, 'error');
    } finally {
      if (!ctx.disposed()) {
        ui.acting = false;
        render();
        ctx.reload.memory();
      }
    }
    return success;
  }

  const summary = (type, title, text) => [
    fields(doc, [[V.fields.type, typeLabel(type)], [V.fields.title, title]]),
    text ? h(doc, 'div', { class: 'md clamp' }, renderMarkdown(doc, text)) : null
  ];

  function decide(action, id) {
    const p = data()?.pending.find(x => x.id === id);
    if (!p) return;
    const A = V.actions;
    const approve = action === 'approve';
    write({ project: ctx.project(), op: action, proposal: id }, {
      // The proposal leaves the list: the focus moves to its heading.
      focusId: 'mem-pending-heading',
      title: approve ? A.approveTitle : A.rejectTitle,
      body: [...summary(p.type, p.title, p.body), h(doc, 'p', { text: approve ? A.approveBody : A.rejectBody })],
      label: approve ? A.approve : A.reject,
      tone: approve ? 'normal' : 'danger',
      done: approve ? t('memory.view.actions.approved', { id }) : t('memory.view.actions.rejected', { id })
    });
  }

  function recordAction(action) {
    const record = selectedRecord();
    if (!record) return;
    if (action === 'edit') { openForm(record); return; }
    const A = V.actions;
    const conf = {
      archive: [A.archiveTitle, A.archiveBody, A.archive, 'normal', 'memory.view.actions.archived'],
      restore: [A.restoreTitle, A.restoreBody, A.restore, 'normal', 'memory.view.actions.restored'],
      delete: [A.deleteTitle, A.deleteBody, A.delete, 'danger', 'memory.view.actions.deleted']
    }[action];
    if (!conf) return;
    write({ project: ctx.project(), op: action, record: record.id }, {
      title: conf[0], body: [...summary(record.type, record.title, null), h(doc, 'p', { text: conf[1] })], label: conf[2], tone: conf[3], done: t(conf[4], { id: record.id }),
      focusId: action === 'delete' ? 'mem-records-heading' : 'mem-detail-title'
    }).then(ok => { if (ok && action === 'delete') { ui.selected = null; render(); } });
  }

  // ---- Form -------------------------------------------------------------------------

  function openForm(record = null) {
    if (!ctx.has(MEMORY_WRITE_TOOL)) return;
    ui.form = record ? { mode: 'update', record: record.id } : { mode: 'add' };
    el('mem-form').hidden = false;
    el('mem-main').hidden = true;
    setText(el('mem-form-title'), record ? V.form.editHeading : V.form.addHeading);
    setText(el('mf-submit'), record ? V.form.save : V.form.add);
    el('mf-type').value = record?.type ?? 'decision';
    el('mf-title').value = record?.title ?? '';
    el('mf-body').value = record?.body ?? '';
    el('mf-tags').value = record?.tags.join(', ') ?? '';
    setText(el('mf-error'), '');
    el('mem-form-title').focus();
  }

  function closeForm() {
    const wasEdit = ui.form?.mode === 'update';
    ui.form = null;
    el('mem-form').hidden = true;
    render();
    el(wasEdit ? 'mem-detail-title' : 'mem-add').focus();
  }

  async function submitForm(event) {
    event.preventDefault();
    if (!ui.form || ui.acting) return;
    const tags = el('mf-tags').value.split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
    const input = { project: ctx.project(), op: ui.form.mode, type: el('mf-type').value, title: el('mf-title').value.trim(), body: el('mf-body').value.trim(), tags };
    if (ui.form.mode === 'update') input.record = ui.form.record;
    const E = V.form.errors;
    if (!input.title) { setText(el('mf-error'), E.title); el('mf-title').focus(); return; }
    if (!input.body) { setText(el('mf-error'), E.body); el('mf-body').focus(); return; }
    if (tags.length > LIMITS.tagsMax || !tags.every(tag => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(tag))) { setText(el('mf-error'), E.tags); el('mf-tags').focus(); return; }
    if (!MemoryWriteInput.safeParse(input).success) { setText(el('mf-error'), E.invalid); return; }
    setText(el('mf-error'), '');
    const editing = ui.form.mode === 'update';
    const ok = await write(input, {
      title: editing ? V.form.confirmEditTitle : V.form.confirmAddTitle,
      body: [...summary(input.type, input.title, input.body), h(doc, 'p', { text: editing ? V.form.confirmEditBody : V.form.confirmAddBody })],
      label: editing ? V.form.save : V.form.add,
      done: editing ? V.form.saved : V.form.added
    });
    if (ok && ui.form) closeForm();
  }

  // ---- Wiring -------------------------------------------------------------------------

  function reloadWithFilters() {
    ui.filters = { query: el('mem-query').value, type: el('mem-type').value, includeArchived: el('mem-archived').checked };
    ui.page.reset();
    ctx.reload.memory();
  }

  on(el('mem-filters'), 'submit', event => { event.preventDefault(); reloadWithFilters(); });
  on(el('mem-type'), 'change', reloadWithFilters);
  on(el('mem-archived'), 'change', reloadWithFilters);
  on(el('mem-add'), 'click', () => openForm());
  on(el('mem-more'), 'click', () => { ui.page.more(); renderList(); });
  wireListbox(on, el('mem-list'), (id, { focus }) => { ui.selected = id; renderList(); renderDetail(); if (focus) el('mem-detail-title').focus(); });
  on(el('mem-pending'), 'click', event => {
    const b = event.target.closest?.('[data-action]');
    if (b) decide(b.dataset.action, b.dataset.proposal);
  });
  on(el('mem-detail-actions'), 'click', event => {
    const b = event.target.closest?.('[data-action]');
    if (b) recordAction(b.dataset.action);
  });
  const closeDetail = () => {
    const id = ui.selected;
    ui.selected = null;
    renderList();
    renderDetail();
    [...el('mem-list').querySelectorAll('[role=option]')].find(o => o.dataset.key === id)?.focus();
  };
  on(el('mem-detail-close'), 'click', closeDetail);
  on(el('mem-detail'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeDetail(); } });
  on(el('mem-form'), 'submit', submitForm);
  on(el('mf-cancel'), 'click', closeForm);
  on(el('mem-form'), 'keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeForm(); } });
  on(el('mem-context-form'), 'submit', event => {
    event.preventDefault();
    const project = ctx.project();
    const purpose = el('mem-purpose').value.trim();
    const input = purpose ? { project, purpose } : { project };
    context.load(signature(input), signal => ctx.read(CONTEXT_TOOL, input, parseContextOutput, signal, project));
  });

  return {
    fillStaticText,
    render,
    args,
    activate() { if (res().state.status === 'idle' && ctx.has(MEMORY_TOOL)) ctx.reload.memory(); },
    reset() {
      ui.selected = null;
      ui.page.reset();
      context.reset();
      if (ui.form) { ui.form = null; el('mem-form').hidden = true; }
      render();
    },
    dispose() { context.abort(); }
  };
}
