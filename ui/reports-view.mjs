// Reports panel (v1.0): task reports (workspace_report), handoff packages
// (workspace_handoff) and the local Claude Code session snapshot.
//
// Reports and packages are read-only to produce. Saving a report to the
// vault (app-only workspace_vault_save) or proposing it to memory
// (workspace_memory_propose) changes state and is confirmed first. Files are
// downloaded through the host (MCP Apps ui/download-file) only when the host
// declares that capability; copying to the clipboard is always offered, with a
// selectable text fallback where the clipboard is blocked.
import { strings, t } from '../i18n/en.mjs';
import { LIMITS as KNOWLEDGE_LIMITS, VAULT_SAVE_TOOL, VaultSaveInput, VaultSaveOutput } from '../shared/knowledge-contract.mjs';
import { HANDOFF_TARGETS, HANDOFF_TOOL, LIMITS as MEMORY_LIMITS, MEMORY_PROPOSE_TOOL, MemoryProposeInput, MemoryProposeOutput, parseHandoffOutput } from '../shared/memory-contract.mjs';
import { LIMITS, REPORT_TOOL, TASKS_TOOL, parseReportOutput } from '../shared/tasks-contract.mjs';
import { chip, fields, fill, fillSelect, formatDateTime, h, memo, setText, signature } from './dom.mjs';
import { blocker, createResource, formatBytes, labelOf, parserOf, resourceBlocker, stateCard } from './kit.mjs';
import { renderMarkdown } from './markdown.mjs';
import { resultBlock, revisionLabel, taskStateLabel } from './tasks-view.mjs';

const V = strings.reports.view;
const TV = strings.tasks.view;
const parseSave = parserOf(VaultSaveOutput);
const parsePropose = parserOf(MemoryProposeOutput);
const encoder = new TextEncoder();

export function createReportsPanel(ctx) {
  const { doc, on } = ctx;
  const el = id => doc.getElementById(id);
  const ui = { picked: new Set(), acting: false };
  const pickerMemo = memo();
  const reportMemo = memo();
  const handoffMemo = memo();
  const report = createResource({ describe: ctx.describeError, onChange: () => renderReport() });
  const handoff = createResource({ describe: ctx.describeError, onChange: () => renderHandoff() });

  const tasksState = () => ctx.resources.tasks.state;

  function fillStaticText() {
    const S = V;
    const map = {
      'rep-heading': S.heading, 'rep-intro': S.intro, 'rep-pick-label': S.pick, 'rep-title-label': S.title, 'rep-generate': S.generate,
      'ho-heading': S.handoff.heading, 'ho-intro': S.handoff.intro, 'ho-target-label': S.handoff.target, 'ho-purpose-label': S.handoff.purpose,
      'ho-memory-label': S.handoff.includeMemory, 'ho-create': S.handoff.create
    };
    for (const [id, text] of Object.entries(map)) el(id).textContent = text;
    el('rep-title').setAttribute('placeholder', S.titlePlaceholder);
    el('ho-purpose').setAttribute('placeholder', S.handoff.purposePlaceholder);
    fillSelect(doc, el('ho-target'), HANDOFF_TARGETS.map(x => [x, S.handoff.targets[x]]), 'generic');
    render();
  }

  // ---- Task picker -----------------------------------------------------------------

  function renderPicker() {
    const blocked = blocker(ctx, [TASKS_TOOL], strings.shell.features.tasks);
    const state = tasksState();
    const tasks = state.status === 'ok' ? state.data.tasks : [];
    for (const handle of [...ui.picked]) if (!tasks.some(x => x.handle === handle)) ui.picked.delete(handle);
    pickerMemo(signature([blocked, state.status, state.error, tasks.map(x => [x.handle, x.title, x.state]), [...ui.picked], ui.acting, ctx.has(REPORT_TOOL)]), () => {
      const container = el('rep-picker');
      const empty = blocked ?? resourceBlocker(state);
      el('rep-generate').hidden = !ctx.has(REPORT_TOOL);
      if (empty) { fill(container, stateCard(doc, empty)); setText(el('rep-pick-count'), ''); updateButtons(); return; }
      if (!tasks.length) { fill(container, stateCard(doc, ['no-tasks', TV.empty.title, V.noTasks])); setText(el('rep-pick-count'), ''); updateButtons(); return; }
      const full = ui.picked.size >= LIMITS.reportTasksMax;
      fill(container, tasks.map(task => h(doc, 'label', { class: 'check' },
        h(doc, 'input', { type: 'checkbox', value: task.handle, checked: ui.picked.has(task.handle), disabled: full && !ui.picked.has(task.handle) }),
        h(doc, 'span', { text: t('tasks.view.create.taskOption', { title: task.title, handle: task.handle, state: taskStateLabel(task.state) }) }))));
      setText(el('rep-pick-count'), t('reports.view.picked', { count: ui.picked.size, max: LIMITS.reportTasksMax }));
      updateButtons();
    });
  }

  function updateButtons() {
    el('rep-generate').disabled = ui.picked.size === 0 || report.busy;
    el('ho-create').disabled = handoff.busy;
  }

  // ---- Report -------------------------------------------------------------------------

  function generate() {
    if (!ui.picked.size || !ctx.has(REPORT_TOOL)) return;
    const project = ctx.project();
    const input = { project, tasks: [...ui.picked] };
    const title = el('rep-title').value.trim();
    if (title) input.title = title;
    report.load(signature(input), signal => ctx.read(REPORT_TOOL, input, parseReportOutput, signal, project));
    updateButtons();
  }

  function renderReport() {
    const state = report.state;
    reportMemo(signature([state.status, state.error, state.data, ui.acting, ctx.canDownload(), ctx.has(VAULT_SAVE_TOOL), ctx.has(MEMORY_PROPOSE_TOOL)]), () => {
      updateButtons();
      const container = el('rep-output');
      if (state.status === 'idle') { fill(container); return; }
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const r = state.data.report;
      const button = (action, text, cls = null) => h(doc, 'button', { type: 'button', class: cls, disabled: ui.acting, dataset: { action }, text });
      fill(container, h(doc, 'article', { class: 'card report', dataset: { report: 'task-report' } },
        h(doc, 'h3', { text: r.title }),
        h(doc, 'p', { class: 'sub', text: t('reports.view.generatedAt', { time: formatDateTime(r.generatedAt), count: r.sections.length }) }),
        h(doc, 'div', { class: 'actions' },
          ctx.canDownload() ? button('download-report', strings.shell.actions.download) : null,
          button('copy-report', strings.shell.actions.copy),
          ctx.has(VAULT_SAVE_TOOL) ? button('save-vault', V.saveVault) : null,
          ctx.has(MEMORY_PROPOSE_TOOL) ? button('propose-memory', V.proposeMemory) : null),
        h(doc, 'div', { class: 'copy-area', dataset: { copy: 'report' } }),
        r.sections.map(section => h(doc, 'section', { class: 'report-section', dataset: { task: section.task } },
          h(doc, 'h4', { class: 'kv' }, h(doc, 'span', { text: section.title }), h(doc, 'code', { class: 'handle', text: section.task })),
          h(doc, 'p', { class: 'chips' }, chip(doc, labelOf(TV.provider, section.provider), { provider: section.provider }), chip(doc, taskStateLabel(section.state), { state: section.state }), revisionLabel(doc, section.revision)),
          section.result ? resultBlock(doc, section.result) : h(doc, 'p', { class: 'sub', text: TV.resultPending })))));
    });
  }

  const reportFile = r => `${r.title.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'report'}.md`;

  async function saveToVault() {
    const r = report.state.data?.report;
    if (!r) return;
    const project = ctx.project();
    const input = { project, kind: 'report', title: r.title.slice(0, 160), content: r.markdown };
    if (r.sections.length === 1) input.source = r.sections[0].task;
    if (encoder.encode(r.markdown).length > KNOWLEDGE_LIMITS.saveBytesMax || !VaultSaveInput.safeParse(input).success) {
      ctx.message(V.tooLarge, 'error');
      return;
    }
    await act({
      title: V.saveTitle, body: [fields(doc, [[V.fields.title, input.title], [V.fields.size, formatBytes(encoder.encode(r.markdown).length)]]), h(doc, 'p', { text: V.saveBody })], label: V.saveVault,
      run: () => ctx.read(VAULT_SAVE_TOOL, input, parseSave, undefined, project),
      done: data => t('reports.view.saved', { path: data.saved.path })
    });
  }

  async function proposeToMemory() {
    const r = report.state.data?.report;
    if (!r) return;
    const project = ctx.project();
    // A proposal carries the section summaries, bounded to the memory body limit.
    let body = r.sections.map(x => [`## ${x.title} (${x.task})`, x.result ? x.result.summary : ''].join('\n')).join('\n\n');
    if (body.length > MEMORY_LIMITS.bodyMax) body = `${body.slice(0, MEMORY_LIMITS.bodyMax - 1)}…`;
    if (!body.trim()) body = r.title;
    const input = { project, type: r.sections.length === 1 ? 'task-summary' : 'review', title: r.title.slice(0, MEMORY_LIMITS.titleMax), body, tags: [] };
    if (r.sections.length === 1) input.task = r.sections[0].task;
    if (!MemoryProposeInput.safeParse(input).success) { ctx.message(V.tooLarge, 'error'); return; }
    await act({
      title: V.proposeTitle,
      body: [fields(doc, [[V.fields.title, input.title], [V.fields.type, labelOf(strings.memory.view.type, input.type)]]), h(doc, 'p', { text: V.proposeBody })],
      label: V.proposeMemory,
      run: () => ctx.read(MEMORY_PROPOSE_TOOL, input, parsePropose, undefined, project),
      done: data => t('reports.view.proposed', { id: data.proposal.id }),
      after: () => ctx.reload.memory()
    });
  }

  async function act({ title, body, label, run, done, after = null }) {
    if (ui.acting) return;
    const ok = await ctx.confirm({ title, body, confirmLabel: label });
    if (!ok || ctx.disposed()) return;
    ui.acting = true;
    renderReport();
    try {
      const data = await run();
      if (ctx.disposed()) return;
      ctx.message(done(data), 'ok');
      after?.();
    } catch (e) {
      if (!ctx.disposed()) ctx.message(ctx.describeError(e), 'error');
    } finally {
      if (!ctx.disposed()) { ui.acting = false; renderReport(); }
    }
  }

  // ---- Handoff --------------------------------------------------------------------------

  function createHandoff() {
    if (!ctx.has(HANDOFF_TOOL)) return;
    const project = ctx.project();
    const input = { project, target: el('ho-target').value, tasks: [...ui.picked], includeMemory: el('ho-memory').checked };
    const purpose = el('ho-purpose').value.trim();
    if (purpose) input.purpose = purpose;
    handoff.load(signature(input), signal => ctx.read(HANDOFF_TOOL, input, parseHandoffOutput, signal, project));
    updateButtons();
  }

  function renderHandoff() {
    const blocked = blocker(ctx, [HANDOFF_TOOL], strings.shell.features.handoff);
    fill(el('ho-blocker'), blocked ? stateCard(doc, blocked) : null);
    el('ho-main').hidden = Boolean(blocked);
    const state = handoff.state;
    handoffMemo(signature([blocked, state.status, state.error, state.data, ctx.canDownload()]), () => {
      updateButtons();
      const container = el('ho-output');
      if (blocked || state.status === 'idle') { fill(container); return; }
      const empty = resourceBlocker(state);
      if (empty) { fill(container, stateCard(doc, empty)); return; }
      const p = state.data.handoff;
      fill(container, h(doc, 'article', { class: 'card report', dataset: { report: 'handoff', target: p.target } },
        h(doc, 'h3', { text: p.title }),
        fields(doc, [
          [V.handoff.fields.target, labelOf(V.handoff.targets, p.target)],
          [V.handoff.fields.file, h(doc, 'code', { text: p.fileName })],
          [V.handoff.fields.size, formatBytes(p.bytes)],
          [V.handoff.fields.sources, String(p.sources.length)]
        ]),
        p.truncated ? h(doc, 'p', { class: 'note', text: V.handoff.truncated }) : null,
        h(doc, 'div', { class: 'actions' },
          ctx.canDownload() ? h(doc, 'button', { type: 'button', class: 'primary', dataset: { action: 'download-handoff' }, text: strings.shell.actions.download }) : null,
          h(doc, 'button', { type: 'button', dataset: { action: 'copy-handoff' }, text: strings.shell.actions.copy })),
        ctx.canDownload() ? null : h(doc, 'p', { class: 'sub', dataset: { note: 'no-download' }, text: strings.shell.actions.noDownload }),
        h(doc, 'div', { class: 'copy-area', dataset: { copy: 'handoff' } }),
        h(doc, 'details', { class: 'preview' }, h(doc, 'summary', { text: V.handoff.preview }), h(doc, 'div', { class: 'md scroll' }, renderMarkdown(doc, p.markdown)))));
    });
  }

  function render() {
    const blocked = blocker(ctx, [REPORT_TOOL], strings.shell.features.reports);
    fill(el('rep-blocker'), blocked && !ctx.has(HANDOFF_TOOL) ? stateCard(doc, blocked) : null);
    el('rep-main').hidden = Boolean(blocked) && !ctx.has(HANDOFF_TOOL);
    el('rep-report-section').hidden = Boolean(blocked);
    renderPicker();
    renderReport();
    renderHandoff();
  }

  // ---- Wiring ---------------------------------------------------------------------------

  on(el('rep-picker'), 'change', event => {
    const box = event.target;
    if (box?.type !== 'checkbox') return;
    if (box.checked) ui.picked.add(box.value); else ui.picked.delete(box.value);
    renderPicker();
  });
  on(el('rep-generate'), 'click', generate);
  on(el('ho-create'), 'click', createHandoff);
  on(el('rep-output'), 'click', event => {
    const action = event.target.closest?.('[data-action]')?.dataset.action;
    const r = report.state.data?.report;
    if (!action || !r) return;
    if (action === 'download-report') ctx.download({ fileName: reportFile(r), mimeType: 'text/markdown', text: r.markdown });
    else if (action === 'copy-report') ctx.copy(r.markdown, el('rep-output').querySelector('[data-copy=report]'));
    else if (action === 'save-vault') saveToVault();
    else if (action === 'propose-memory') proposeToMemory();
  });
  on(el('ho-output'), 'click', event => {
    const action = event.target.closest?.('[data-action]')?.dataset.action;
    const p = handoff.state.data?.handoff;
    if (!action || !p) return;
    if (action === 'download-handoff') ctx.download({ fileName: p.fileName, mimeType: 'text/markdown', text: p.markdown });
    else if (action === 'copy-handoff') ctx.copy(p.markdown, el('ho-output').querySelector('[data-copy=handoff]'));
  });

  return {
    fillStaticText,
    render,
    activate() { if (tasksState().status === 'idle') ctx.reload.tasks(); },
    reset() {
      ui.picked.clear();
      report.reset();
      handoff.reset();
      render();
    },
    dispose() { report.abort(); handoff.abort(); }
  };
}
