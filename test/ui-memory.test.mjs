// Behavioral tests of the Memory panel (v1.0): filters, records, proposals
// and owner edits through the app-only workspace_memory_write tool (always
// confirmed first), and the context preview.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strings, t } from '../i18n/en.mjs';
import { MH } from './ui-fixtures/backend.mjs';
import { action, active, assertCleanText, callsOf, emptyReason, openPanel, optionKeys, optionsIn, tick, waitFor } from './ui-fixtures/helpers.mjs';

const V = strings.memory.view;
const memoryArgs = backend => backend.named('workspace_memory').at(-1).args;
const writes = backend => backend.named('workspace_memory_write').map(c => c.args);

async function openMemory(options = {}) {
  const r = await openPanel({ tab: 'memory', ...options });
  await waitFor(() => optionsIn(r.h, 'mem-list').length > 0, { message: 'memory records' });
  return r;
}

const openRecord = async (h, id) => {
  h.click(optionsIn(h, 'mem-list').find(o => o.dataset.key === id));
  await waitFor(() => h.$('mem-detail').dataset.record === id && !h.$('mem-detail').hidden, { message: `record ${id}` });
};

test('memory: records, totals, retention, type filter, search and archived records', async () => {
  const { h, backend } = await openMemory();
  try {
    assert.deepEqual(optionKeys(h, 'mem-list'), [MH.DECISION, MH.OBJECTIVE]);
    assert.deepEqual(memoryArgs(backend), { project: 'woodland', includeArchived: false, limit: 100 });
    assert.match(h.text('mem-totals'), new RegExp(t('memory.view.typeCount', { type: V.type.decision, count: 1 })));
    assert.match(h.text('mem-totals'), new RegExp(t('memory.view.retention', { days: 365 })));
    h.fillIn(h.$('mem-type'), 'objective');
    await waitFor(() => optionKeys(h, 'mem-list').join() === MH.OBJECTIVE, { message: 'type filter' });
    assert.deepEqual(memoryArgs(backend), { project: 'woodland', includeArchived: false, limit: 100, type: 'objective' });
    h.fillIn(h.$('mem-type'), 'all');
    h.fillIn(h.$('mem-query'), 'sqlite');
    h.submit(h.$('mem-filters'));
    await waitFor(() => optionKeys(h, 'mem-list').join() === MH.DECISION, { message: 'search' });
    assert.equal(memoryArgs(backend).query, 'sqlite');
    h.fillIn(h.$('mem-query'), 'nothing-matches');
    h.submit(h.$('mem-filters'));
    await waitFor(() => emptyReason(h, 'mem-list') === 'filtered', { message: 'filtered empty' });
    h.fillIn(h.$('mem-query'), '');
    h.fillIn(h.$('mem-archived'), true);
    await waitFor(() => optionsIn(h, 'mem-list').length === 3, { message: 'archived included' });
    const archived = optionsIn(h, 'mem-list').find(o => o.dataset.key === MH.ARCHIVED);
    assert.equal(archived.dataset.status, 'archived');
    assert.equal(archived.querySelector('[data-status=archived]').textContent, V.status.archived);
    // Record detail with the body rendered as safe Markdown.
    await openRecord(h, MH.DECISION);
    assert.equal(h.text('mem-detail-title'), 'Use SQLite for the fixture cache');
    assert.equal(h.$('mem-detail-body').querySelector('.md strong').textContent, 'simplicity');
    assertCleanText(h);
  } finally { await h.close(); }
});

test('memory: pending proposals are approved or rejected only after confirmation', async () => {
  const { h, backend } = await openMemory();
  try {
    assert.ok(backend.appOnly.includes('workspace_memory_write'));
    const proposals = () => [...h.$('mem-pending').querySelectorAll('li[data-proposal]')];
    assert.deepEqual(proposals().map(p => p.dataset.proposal), [MH.PROPOSAL, MH.DUPLICATE]);
    assert.match(proposals()[1].textContent, new RegExp(t('memory.view.duplicateOf', { id: MH.DECISION })));
    assert.match(proposals()[0].textContent, new RegExp(t('memory.view.proposedByTask', { task: 'T-AAAAAAAA', time: '' }).trim()));
    h.click(proposals()[0].querySelector('[data-action=approve]'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.actions.approveTitle);
    assert.match(h.dialog.body(), /Parser audit fixture summary/);
    h.dialog.cancel();
    await tick(20);
    assert.equal(writes(backend).length, 0, 'cancel writes nothing');
    h.click(proposals()[0].querySelector('[data-action=approve]'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write');
    assert.deepEqual(writes(backend)[0], { project: 'woodland', op: 'approve', proposal: MH.PROPOSAL });
    await waitFor(() => proposals().length === 1 && optionsIn(h, 'mem-list').length === 3, { message: 'reloaded after approval' });
    assert.equal(h.text('message'), t('memory.view.actions.approved', { id: MH.PROPOSAL }));
    h.click(proposals()[0].querySelector('[data-action=reject]'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.$('dialog-confirm').dataset.tone, 'danger');
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write', 2);
    assert.deepEqual(writes(backend)[1], { project: 'woodland', op: 'reject', proposal: MH.DUPLICATE });
    await waitFor(() => h.$('mem-pending').querySelector('[data-empty=no-proposals]'), { message: 'no proposals left' });
  } finally { await h.close(); }
});

test('memory: add, edit, archive, restore and delete are confirmed; delete is destructive', async () => {
  const { h, backend } = await openMemory();
  try {
    // Add with validation.
    h.click(h.$('mem-add'));
    assert.equal(h.$('mem-form').hidden, false);
    assert.equal(active(h), h.$('mem-form-title'));
    h.submit(h.$('mem-form'));
    assert.equal(h.text('mf-error'), V.form.errors.title);
    h.fillIn(h.$('mf-title'), 'Cache keys are hashed');
    h.fillIn(h.$('mf-body'), 'Use **sha256** prefixes.');
    h.fillIn(h.$('mf-tags'), 'Bad Tag');
    h.submit(h.$('mem-form'));
    assert.equal(h.text('mf-error'), V.form.errors.tags);
    h.fillIn(h.$('mf-tags'), 'cache, hashing');
    h.fillIn(h.$('mf-type'), 'requirement');
    h.submit(h.$('mem-form'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.form.confirmAddTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write');
    assert.deepEqual(writes(backend)[0], { project: 'woodland', op: 'add', type: 'requirement', title: 'Cache keys are hashed', body: 'Use **sha256** prefixes.', tags: ['cache', 'hashing'] });
    await waitFor(() => h.$('mem-form').hidden && optionKeys(h, 'mem-list').includes('M-DDDDDDDD'), { message: 'added' });
    // Edit.
    await openRecord(h, 'M-DDDDDDDD');
    h.click(action(h, 'mem-detail-actions', 'edit'));
    assert.equal(h.$('mf-title').value, 'Cache keys are hashed');
    h.fillIn(h.$('mf-title'), 'Cache keys are hashed with sha256');
    h.submit(h.$('mem-form'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.form.confirmEditTitle);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write', 2);
    assert.equal(writes(backend)[1].op, 'update');
    assert.equal(writes(backend)[1].record, 'M-DDDDDDDD');
    assert.equal(writes(backend)[1].title, 'Cache keys are hashed with sha256');
    await waitFor(() => h.text('mem-detail-title') === 'Cache keys are hashed with sha256', { message: 'edited' });
    // Archive, then restore (archived records need the filter).
    h.click(action(h, 'mem-detail-actions', 'archive'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write', 3);
    assert.deepEqual(writes(backend)[2], { project: 'woodland', op: 'archive', record: 'M-DDDDDDDD' });
    h.fillIn(h.$('mem-archived'), true);
    await waitFor(() => optionKeys(h, 'mem-list').includes('M-DDDDDDDD') && action(h, 'mem-detail-actions', 'restore'), { message: 'restore offered' });
    h.click(action(h, 'mem-detail-actions', 'restore'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write', 4);
    assert.equal(writes(backend)[3].op, 'restore');
    // Delete: destructive confirmation; cancel first.
    await waitFor(() => action(h, 'mem-detail-actions', 'delete') && !action(h, 'mem-detail-actions', 'delete').disabled);
    h.click(action(h, 'mem-detail-actions', 'delete'));
    await waitFor(() => h.dialog.open);
    assert.equal(h.dialog.title(), V.actions.deleteTitle);
    assert.equal(h.$('dialog-confirm').dataset.tone, 'danger');
    h.dialog.cancel();
    await tick(20);
    assert.equal(writes(backend).length, 4);
    h.click(action(h, 'mem-detail-actions', 'delete'));
    await waitFor(() => h.dialog.open);
    h.dialog.confirm();
    await callsOf(backend, 'workspace_memory_write', 5);
    assert.deepEqual(writes(backend)[4], { project: 'woodland', op: 'delete', record: 'M-DDDDDDDD' });
    await waitFor(() => !optionKeys(h, 'mem-list').includes('M-DDDDDDDD') && h.$('mem-detail').hidden, { message: 'deleted' });
    assertCleanText(h);
  } finally { await h.close(); }
});

test('memory: context preview reads workspace_context and renders the package safely', async () => {
  const { h, backend } = await openMemory();
  try {
    h.fillIn(h.$('mem-purpose'), 'cache design');
    h.submit(h.$('mem-context-form'));
    await callsOf(backend, 'workspace_context');
    assert.deepEqual(backend.named('workspace_context')[0].args, { project: 'woodland', purpose: 'cache design', maxBytes: 24000 });
    await waitFor(() => h.$('mem-context').querySelector('.md'), { message: 'context' });
    assert.match(h.text('mem-context'), /Use SQLite for the fixture cache/);
    assert.equal(h.$('mem-context').querySelector('[data-source=memory]').textContent, t('memory.view.context.source', { kind: V.context.kind.memory, ref: MH.DECISION }));
  } finally { await h.close(); }
});

test('memory: without the write tool the panel is read-only', async () => {
  const { h } = await openMemory({ backend: { tools: ['workspace_memory', 'workspace_projects'] } });
  try {
    assert.equal(h.$('mem-add').hidden, true);
    assert.equal(h.$('mem-pending').querySelector('[data-action=approve]'), null);
    await openRecord(h, MH.DECISION);
    assert.equal(h.$('mem-detail-actions').children.length, 0);
    assert.equal(h.$('mem-context-section').hidden, true, 'no context preview without workspace_context');
  } finally { await h.close(); }
});
