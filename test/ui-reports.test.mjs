// Behavioral tests of the Reports panel (v1.0): task reports, handoff
// packages, host downloads versus the copy fallback, and the confirmed
// "save to vault" (app-only) and "propose to memory" actions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { TH } from './ui-fixtures/backend.mjs';
import { action, active, assertCleanText, callsOf, emptyReason, openPanel, tick, waitFor } from './ui-fixtures/helpers.mjs';

const V = strings.reports.view;
const pick = (h, handle) => h.fillIn(h.$('rep-picker').querySelector(`input[value="${handle}"]`), true);

async function openReports(options = {}) {
  const r = await openPanel({ tab: 'reports', ...options });
  await waitFor(() => r.h.$('rep-picker').querySelectorAll('input[type=checkbox]').length === 4, { message: 'task picker' });
  return r;
}

async function generate(h, backend, handles, title = null) {
  for (const handle of handles) pick(h, handle);
  if (title) h.fillIn(h.$('rep-title'), title);
  h.click(h.$('rep-generate'));
  await callsOf(backend, 'workspace_report');
  await waitFor(() => h.$('rep-output').querySelector('[data-report=task-report]'), { message: 'report rendered' });
}

test('reports: pick tasks, generate a report and render its sections and findings', async () => {
  const { h, backend } = await openReports();
  try {
    assert.equal(h.$('rep-generate').disabled, true, 'a report needs at least one task');
    await generate(h, backend, [TH.DONE, TH.FAILED], 'Weekly fixture report');
    assert.deepEqual(backend.named('workspace_report')[0].args, { project: 'woodland', tasks: [TH.DONE, TH.FAILED], title: 'Weekly fixture report' });
    assert.equal(h.text('rep-pick-count'), t('reports.view.picked', { count: 2, max: 20 }));
    const report = h.$('rep-output').querySelector('[data-report=task-report]');
    assert.equal(report.querySelector('h3').textContent, 'Weekly fixture report');
    const sections = [...report.querySelectorAll('.report-section')];
    assert.deepEqual(sections.map(s => s.dataset.task), [TH.DONE, TH.FAILED]);
    assert.equal(sections[0].querySelectorAll('.finding').length, 2);
    assert.equal(sections[0].querySelector('.evidence[data-verified=false] .mark').textContent, strings.tasks.view.evidence.unverified);
    assert.equal(sections[1].querySelector('.sub').textContent, strings.tasks.view.resultPending);
    assert.equal(sections[0].querySelector('.revision').textContent, '0123456789ab on main', 'each section names its analyzed revision');
    assert.equal(sections[1].querySelector('.revision').textContent, strings.tasks.view.revision.unknown);
    assert.equal(action(h, 'rep-output', 'download-report'), null, 'no download without host support');
    assertCleanText(h);
  } finally { await h.close(); }
});

test('reports: handoff packages download through the host when it supports ui/download-file', async () => {
  const { h, backend } = await openReports({ hostCapabilities: { downloadFile: {} } });
  try {
    pick(h, TH.DONE);
    h.fillIn(h.$('ho-target'), 'chatgpt');
    h.fillIn(h.$('ho-purpose'), 'Second opinion');
    h.click(h.$('ho-create'));
    await callsOf(backend, 'workspace_handoff');
    assert.deepEqual(backend.named('workspace_handoff')[0].args, { project: 'woodland', target: 'chatgpt', tasks: [TH.DONE], includeMemory: true, purpose: 'Second opinion' });
    await waitFor(() => action(h, 'ho-output', 'download-handoff'), { message: 'handoff rendered' });
    assert.equal(h.$('ho-output').querySelector('[data-report=handoff]').dataset.target, 'chatgpt');
    assert.match(h.text('ho-output'), /handoff-chatgpt\.md/);
    h.click(action(h, 'ho-output', 'download-handoff'));
    await waitFor(() => h.downloads.length === 1, { message: 'download request' });
    const [resource] = h.downloads[0].contents;
    assert.equal(resource.type, 'resource');
    assert.equal(resource.resource.uri, 'file:///handoff-chatgpt.md');
    assert.equal(resource.resource.mimeType, 'text/markdown');
    assert.match(resource.resource.text, /# Handoff for chatgpt/);
    await waitFor(() => h.text('message') === t('shell.actions.downloadRequested', { file: 'handoff-chatgpt.md' }));
  } finally { await h.close(); }
  // A host that refuses the download is reported truthfully.
  const { h: h2, backend: b2 } = await openReports({ hostCapabilities: { downloadFile: {} }, onDownload: async () => ({ isError: true }) });
  try {
    await generate(h2, b2, [TH.DONE]);
    h2.click(action(h2, 'rep-output', 'download-report'));
    await waitFor(() => h2.text('message') === strings.shell.actions.downloadDenied, { message: 'denied' });
    assert.equal(h2.downloads[0].contents[0].resource.uri, 'file:///Fixture-report.md');
  } finally { await h2.close(); }
});

test('reports: without host downloads, Copy uses the clipboard or a selectable text fallback', async () => {
  const { h, backend } = await openReports();
  try {
    h.click(h.$('ho-create'));
    await callsOf(backend, 'workspace_handoff');
    await waitFor(() => action(h, 'ho-output', 'copy-handoff'), { message: 'handoff' });
    assert.equal(action(h, 'ho-output', 'download-handoff'), null);
    assert.ok(h.$('ho-output').querySelector('[data-note=no-download]'));
    h.click(action(h, 'ho-output', 'copy-handoff'));
    await waitFor(() => h.$('ho-output').querySelector('textarea.copy-text'), { message: 'fallback' });
    const box = h.$('ho-output').querySelector('textarea.copy-text');
    assert.match(box.value, /# Handoff for generic/);
    assert.equal(box.readOnly, true);
    // The raw text is collapsed by default (v1.0 host acceptance) and selected when opened.
    const more = box.closest('details.copy-fallback');
    assert.equal(more.open, false, 'collapsed by default');
    assert.equal(more.querySelector('summary').textContent, strings.shell.actions.copyShow);
    more.open = true;
    more.dispatchEvent(new h.window.Event('toggle'));
    assert.equal(active(h), box, 'the text is focused for manual copy');
    assert.equal(box.selectionStart, 0);
    assert.equal(box.selectionEnd, box.value.length);
    assert.equal(h.text('message'), strings.shell.actions.copyFallback);
  } finally { await h.close(); }
  const { h: h2, backend: b2 } = await openReports({ clipboard: true });
  try {
    await generate(h2, b2, [TH.DONE]);
    h2.click(action(h2, 'rep-output', 'copy-report'));
    await waitFor(() => h2.clipboardWrites.length === 1, { message: 'clipboard write' });
    assert.match(h2.clipboardWrites[0], /^# Fixture report/);
    await waitFor(() => h2.text('message') === strings.shell.actions.copied);
  } finally { await h2.close(); }
});

test('reports: saving to the vault (app-only) and proposing to memory are confirmed first', async () => {
  const { h, backend } = await openReports();
  try {
    await generate(h, backend, [TH.DONE]);
    h.click(action(h, 'rep-output', 'save-vault'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.saveTitle);
    h.dialog.cancel();
    await tick(20);
    assert.equal(backend.named('workspace_vault_save').length, 0);
    h.click(action(h, 'rep-output', 'save-vault'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_vault_save');
    const save = backend.named('workspace_vault_save')[0].args;
    assert.equal(save.kind, 'report');
    assert.equal(save.source, TH.DONE, 'a single-task report keeps its source');
    assert.match(save.content, /^# Fixture report/);
    await waitFor(() => h.text('message').startsWith(t('reports.view.saved', { path: '' })), { message: 'saved message' });
    h.click(action(h, 'rep-output', 'propose-memory'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.proposeTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_propose');
    const proposal = backend.named('workspace_memory_propose')[0].args;
    assert.deepEqual({ type: proposal.type, task: proposal.task, title: proposal.title }, { type: 'task-summary', task: TH.DONE, title: 'Fixture report' });
    assert.match(proposal.body, /## Audit the parser fixture \(T-AAAAAAAA\)/);
    await waitFor(() => h.text('message') === t('reports.view.proposed', { id: 'P-CCCCCCCC' }), { message: 'proposed' });
  } finally { await h.close(); }
});

test('reports: unavailable report and handoff tools leave the session snapshot', async () => {
  const { h } = await openPanel({ tab: 'reports', backend: { tools: ['workspace_projects'] } });
  try {
    assert.equal(emptyReason(h, 'rep-blocker'), 'unavailable');
    assert.equal(h.$('rep-main').hidden, true);
    assert.equal(h.text('reports-heading'), strings.reports.heading);
    assert.match(h.text('report'), /Woodland/, 'the local session snapshot is still shown');
  } finally { await h.close(); }
});
