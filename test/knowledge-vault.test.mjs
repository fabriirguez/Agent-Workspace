import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Note, NoteSummary } from '../shared/knowledge-contract.mjs';
import {
  buildIndex, createVaultIndexer, detectObsidianApp, detectVault, documentText, extractLinks, extractTags, frontmatterRecord, noteTitle,
  parseFrontmatter, queryVault, readNote, saveDocument, slugify, VaultQueryError, VaultSaveError, writeFolderUsable
} from '../knowledge/vault.mjs';
import { tempDir } from './fixtures/knowledge/helpers.mjs';

const write = (root, rel, text, mtime) => {
  const file = join(root, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  if (mtime) utimesSync(file, mtime, mtime);
};
const rejectsCode = (promise, Cls, code) => assert.rejects(promise, e => e instanceof Cls && e.code === code);

/** A vault with notes, links, dot-folders, links on disk and non-Markdown files. */
function makeVault(base) {
  const v = join(base, 'vault');
  const day = n => new Date(Date.UTC(2026, 11, n));
  write(v, 'Home.md', [
    '---', 'title: "Home page"', 'tags:', '  - project', '  - "#overview"', 'status: active', 'aliases: [start, index]', 'Bad Key: ignored', 'nested:', '  child: x', '---',
    '# Not the title', 'Links: [[Ideas]], [[projects/Plan|the plan]], [[Ideas#Section]], [[Missing note]], ![[diagram.png]].',
    'Markdown: [plan](projects/Plan.md), [web](https://example.com/x.md), [abs](/etc/passwd.md), [up](../outside.md), [enc](projects/Second%20plan.md).',
    'Inline #todo and #project/alpha tags; not #123 nor a#b nor `#code`.',
    '```', '#fenced [[Ideas]]', '```'
  ].join('\n'), day(10));
  write(v, 'Ideas.md', '# Ideas\nCaching ideas: cache the graph by mtime. See [[Home]].\n## Section\nMore caching.\n', day(12));
  write(v, 'projects/Plan.md', 'No heading here, mentions caching once. Back to [[Home]] and [[Ideas]].\n', day(11));
  write(v, 'projects/Second plan.md', '---\ntag: draft, review\n---\nSecond plan body.\n', day(9));
  write(v, 'archive/Ideas.md', '# Old ideas\nArchived. Link to [[Ideas]] resolves to the closest: this folder first.\n', day(1));
  write(v, '.obsidian/workspace.md', '# Hidden settings note\n', day(13));
  write(v, '.git/HEAD.md', '# git\n', day(13));
  write(v, '.trash/Deleted.md', '# Deleted\n', day(13));
  write(v, 'notes.txt', 'not markdown', day(13));
  write(base, 'outside/Secret.md', '# Secret outside the vault\n', day(13));
  symlinkSync(join(base, 'outside/Secret.md'), join(v, 'Linked.md'));
  symlinkSync(join(base, 'outside'), join(v, 'linked-folder'));
  return v;
}

test('frontmatter: key/value, inline and block lists; nested maps and invalid keys ignored', () => {
  const { fields, body } = parseFrontmatter('---\ntitle: "Quoted: yes"\ntags: [a, "b c", \'d\']\nlist:\n  - one\n  - two\nempty:\nBad Key: no\nnested:\n  x: 1\n---\nBody\n');
  assert.equal(fields.get('title'), 'Quoted: yes');
  assert.deepEqual(fields.get('tags'), ['a', 'b c', 'd']);
  assert.deepEqual(fields.get('list'), ['one', 'two']);
  assert.deepEqual(fields.get('empty'), []);
  assert.deepEqual(fields.get('nested'), []);
  assert.equal(fields.has('Bad Key'), false);
  assert.equal(body, 'Body\n');
  assert.deepEqual(frontmatterRecord(fields), { title: 'Quoted: yes', tags: 'a, b c, d', list: 'one, two', empty: '', nested: '' });
  assert.equal(parseFrontmatter('---\nno end\n').fields.size, 0, 'an unterminated block is body text');
  assert.equal(parseFrontmatter('text\n---\nk: v\n---\n').fields.size, 0, 'frontmatter must start the file');
  const many = parseFrontmatter(`---\n${Array.from({ length: 80 }, (_, i) => `k${i}: v`).join('\n')}\n---\n`);
  assert.equal(many.fields.size, 50, 'bounded number of keys');
});

test('tags, titles and links', () => {
  const fm = new Map([['tags', ['#one', 'two/three', 'bad tag', '42']], ['tag', 'four, five']]);
  const tags = extractTags(fm, 'text #six and #One again, url http://x.com/#frag, #7 #a/b/ end');
  assert.deepEqual(tags, ['one', 'two/three', 'four', 'five', 'six', 'a/b']);
  assert.equal(extractTags(new Map(), Array.from({ length: 30 }, (_, i) => `#t${i}`).join(' ')).length, 20, 'at most 20 tags');
  assert.equal(noteTitle(new Map([['title', 'From FM']]), '# Heading', 'file'), 'From FM');
  assert.equal(noteTitle(new Map(), 'intro\n# Heading #\n# Second', 'file'), 'Heading');
  assert.equal(noteTitle(new Map(), '## Only h2', 'file name'), 'file name');
  const links = extractLinks('[[A]] [[b/C|alias]] [[D#h|x]] [[#local]] ![[E.md]] [m](F.md#x) [n](<G H.md>) [u](http://x/y.md) [p](/abs.md) [q](img.png)');
  assert.deepEqual(links, [
    { kind: 'wiki', target: 'A' }, { kind: 'wiki', target: 'b/C' }, { kind: 'wiki', target: 'D' }, { kind: 'wiki', target: 'E.md' },
    { kind: 'md', target: 'F.md' }, { kind: 'md', target: 'G H.md' }
  ]);
});

test('index: notes, titles, tags, resolved links and backlinks; dot-folders, links and other files skipped', async () => {
  const base = tempDir('aw-vault-index-');
  try {
    const v = makeVault(base);
    const index = await buildIndex(v, { now: () => Date.UTC(2026, 11, 13) });
    assert.deepEqual(index.notes.map(n => n.path), ['Home.md', 'Ideas.md', 'archive/Ideas.md', 'projects/Plan.md', 'projects/Second plan.md']);
    assert.equal(index.truncated, false);
    assert.equal(index.indexedAt, '2026-12-13T00:00:00.000Z');
    const home = index.byPath.get('Home.md');
    assert.equal(home.title, 'Home page');
    assert.deepEqual(home.tags, ['project', 'overview', 'todo', 'project/alpha']);
    assert.deepEqual(home.links.sort(), ['Ideas.md', 'projects/Plan.md', 'projects/Second plan.md']);
    assert.equal(index.byPath.get('projects/Plan.md').title, 'Plan', 'file name when there is no title or heading');
    assert.deepEqual(index.byPath.get('projects/Second plan.md').tags, ['draft', 'review']);
    assert.deepEqual(index.byPath.get('archive/Ideas.md').links, [], '[[Ideas]] from archive/ resolves to the note in that folder (itself) and is dropped');
    assert.ok(index.byPath.get('projects/Plan.md').links.includes('Ideas.md'), 'elsewhere the shortest path wins');
    assert.deepEqual([...index.backlinks.get('Home.md')].sort(), ['Ideas.md', 'projects/Plan.md']);
    assert.deepEqual([...index.backlinks.get('Ideas.md')].sort(), ['Home.md', 'projects/Plan.md']);
    assert.equal(JSON.stringify(index.notes).includes('Secret'), false, 'linked files and folders are not indexed');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('views: summary, recent, search, tags and note', async () => {
  const base = tempDir('aw-vault-views-');
  try {
    const v = makeVault(base);
    const index = await buildIndex(v);
    const summary = await queryVault(index, { view: 'summary', limit: 3 });
    assert.deepEqual(summary.notes.map(n => n.path), ['Ideas.md', 'projects/Plan.md', 'Home.md']);
    assert.equal(summary.tags.project, 1);
    assert.ok(summary.notes.every(n => NoteSummary.safeParse(n).success));
    assert.equal((await queryVault(index, { view: 'recent', limit: 20 })).notes.length, 5);
    assert.equal((await queryVault(index, { view: 'recent' })).tags, null);
    const search = await queryVault(index, { view: 'search', query: 'caching', limit: 10 });
    assert.deepEqual(search.notes.map(n => n.path), ['Ideas.md', 'projects/Plan.md']);
    assert.match(search.notes[0].snippet, /caching/i);
    assert.equal((await queryVault(index, { view: 'search', query: 'ideas', limit: 1 })).notes[0].path, 'Ideas.md', 'title matches rank first');
    assert.deepEqual((await queryVault(index, { view: 'search', query: 'no-such-word' })).notes, []);
    await rejectsCode(queryVault(index, { view: 'search' }), VaultQueryError, 'queryRequired');
    const tags = await queryVault(index, { view: 'tags' });
    assert.deepEqual(tags.notes, []);
    assert.deepEqual(Object.keys(tags.tags).sort(), ['draft', 'overview', 'project', 'project/alpha', 'review', 'todo']);
    assert.deepEqual((await queryVault(index, { view: 'tags', query: '#project' })).notes.map(n => n.path), ['Home.md'], 'nested tags count for their parent');
    const { note } = await queryVault(index, { view: 'note', note: 'Home.md' });
    assert.ok(Note.safeParse(note).success);
    assert.equal(note.title, 'Home page');
    assert.equal(note.frontmatter.status, 'active');
    assert.equal(note.frontmatter.aliases, 'start, index');
    assert.match(note.content, /^# Not the title/);
    assert.equal(note.truncated, false);
    assert.deepEqual(note.backlinks, ['Ideas.md', 'projects/Plan.md']);
    await rejectsCode(queryVault(index, { view: 'note' }), VaultQueryError, 'noteRequired');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('note reads refuse traversal, dot-folders, links and anything outside the index', async () => {
  const base = tempDir('aw-vault-traversal-');
  try {
    const v = makeVault(base);
    const index = await buildIndex(v);
    for (const bad of ['../outside/Secret.md', 'projects/../Home.md', '/etc/passwd', join(v, 'Home.md'), '.obsidian/workspace.md', 'Linked.md', 'linked-folder/Secret.md', 'notes.txt', 'home.md', '']) {
      await rejectsCode(readNote(index, bad), VaultQueryError, 'noteNotFound');
    }
    // A note replaced by a link after indexing is refused.
    rmSync(join(v, 'Ideas.md'));
    symlinkSync(join(base, 'outside/Secret.md'), join(v, 'Ideas.md'));
    await rejectsCode(readNote(index, 'Ideas.md'), VaultQueryError, 'noteNotFound');
    // A large note is truncated at the contract bound.
    write(v, 'Big.md', `# Big\n${'x'.repeat(70 * 1024)}`);
    const big = await readNote(await buildIndex(v), 'Big.md');
    assert.equal(big.truncated, true);
    assert.ok(big.content.length <= 64 * 1024);
    assert.ok(Note.safeParse(big).success);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('index bounds: file count and depth', async () => {
  const base = tempDir('aw-vault-bounds-');
  try {
    const v = join(base, 'vault');
    for (let i = 0; i < 12; i++) write(v, `n${String(i).padStart(2, '0')}.md`, `# Note ${i}\n`);
    const index = await buildIndex(v, { filesMax: 5 });
    assert.equal(index.notes.length, 5);
    assert.equal(index.truncated, true);
    const deep = join(v, ...Array.from({ length: 30 }, (_, i) => `d${i}`));
    write(deep, 'deep.md', '# Deep\n');
    const all = await buildIndex(v);
    assert.equal(all.notes.some(n => n.path.endsWith('deep.md')), false, 'beyond the depth bound');
    assert.equal(all.truncated, true);
    // The indexer caches by root for its TTL and can be invalidated.
    let clock = 0;
    const indexer = createVaultIndexer({ ttlMs: 1000, now: () => clock });
    const a = await indexer.index(v);
    write(v, 'new.md', '# New\n');
    assert.equal(await indexer.index(v), a);
    indexer.invalidate(v);
    assert.ok((await indexer.index(v)).byPath.has('new.md'));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('vault detection: not configured, missing, linked or misplaced, available', async () => {
  const base = tempDir('aw-vault-detect-');
  try {
    const home = join(base, 'home');
    mkdirSync(join(home, 'Vaults/real'), { recursive: true });
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(home, 'Vaults/real'), join(home, 'Vaults/link'));
    symlinkSync(join(base, 'elsewhere'), join(home, 'Outside'));
    writeFileSync(join(home, 'file.md'), '');
    const project = (vault, vaultWriteFolder = 'Agent Workspace') => ({ id: 'p', knowledge: { graphify: true, vault, vaultWriteFolder } });
    assert.deepEqual(await detectVault(project(null), { home }), { state: 'not-configured', root: null, writeFolder: null });
    assert.equal((await detectVault(project('Vaults/none'), { home })).state, 'missing');
    assert.equal((await detectVault(project('Vaults/link'), { home })).state, 'unavailable', 'a linked vault is refused');
    assert.equal((await detectVault(project('Outside'), { home })).state, 'unavailable', 'a vault resolving outside the home is refused');
    assert.equal((await detectVault(project('file.md'), { home })).state, 'unavailable');
    const ok = await detectVault(project('Vaults/real'), { home });
    assert.deepEqual(ok, { state: 'available', root: join(home, 'Vaults/real'), writeFolder: 'Agent Workspace' });
    for (const bad of ['.', '..', '.hidden', ' padded']) assert.equal((await detectVault(project('Vaults/real', bad), { home })).writeFolder, null, bad);
    assert.equal(await writeFolderUsable(ok.root, 'Agent Workspace'), true, 'missing but creatable');
    symlinkSync(join(base, 'elsewhere'), join(ok.root, 'Linked folder'));
    assert.equal(await writeFolderUsable(ok.root, 'Linked folder'), false);
    assert.equal(await writeFolderUsable(ok.root, null), false);
    assert.equal(detectObsidianApp(join(base, 'Obsidian.app')), false);
    mkdirSync(join(base, 'Obsidian.app'));
    assert.equal(detectObsidianApp(join(base, 'Obsidian.app')), true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('save: new file with frontmatter, never overwrites, numeric suffix on collision', async () => {
  const base = tempDir('aw-vault-save-');
  try {
    const root = join(base, 'vault');
    mkdirSync(root);
    const now = () => new Date(2026, 11, 13, 10, 30).getTime();
    const first = await saveDocument({ root, writeFolder: 'Agent Workspace', kind: 'report', title: 'Graph review: Ñandú & co!', content: '# Findings\nAll good.', source: 'T-ABCDEFGH', now });
    assert.deepEqual(first, { path: 'Agent Workspace/2026-12-13-graph-review-nandu-co.md', bytes: first.bytes, createdAt: new Date(now()).toISOString() });
    const file = join(root, first.path);
    const text = readFileSync(file, 'utf8');
    assert.equal(first.bytes, Buffer.byteLength(text));
    assert.equal(text, documentText({ title: 'Graph review: Ñandú & co!', kind: 'report', source: 'T-ABCDEFGH', createdAt: first.createdAt, content: '# Findings\nAll good.' }));
    const { fields, body } = parseFrontmatter(text);
    assert.equal(fields.get('title'), 'Graph review: Ñandú & co!');
    assert.equal(fields.get('kind'), 'report');
    assert.equal(fields.get('source_task'), 'T-ABCDEFGH');
    assert.equal(fields.get('created'), first.createdAt);
    assert.equal(body, '\n# Findings\nAll good.\n');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'Agent Workspace')).mode & 0o777, 0o700);
    const second = await saveDocument({ root, writeFolder: 'Agent Workspace', kind: 'note', title: 'Graph review: Ñandú & co!', content: 'Other', now });
    assert.equal(second.path, 'Agent Workspace/2026-12-13-graph-review-nandu-co-2.md');
    assert.equal(readFileSync(file, 'utf8'), text, 'the first file is untouched');
    assert.match(readFileSync(join(root, second.path), 'utf8'), /source_task: null/);
    const third = await saveDocument({ root, writeFolder: 'Agent Workspace', kind: 'note', title: '***', content: 'x', now });
    assert.equal(third.path, 'Agent Workspace/2026-12-13-note.md');
    assert.equal(slugify('A'.repeat(100)).length, 60);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('save refuses linked folders, invalid folders and oversized documents; nothing is written outside the vault', async () => {
  const base = tempDir('aw-vault-save-refuse-');
  try {
    const root = join(base, 'vault');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'Linked'));
    const doc = { root, kind: 'note', title: 'T', content: 'c', now: () => Date.UTC(2026, 11, 13, 12) };
    await rejectsCode(saveDocument({ ...doc, writeFolder: 'Linked' }), VaultSaveError, 'notWritable');
    assert.deepEqual(readdirSync(outside), [], 'nothing written through the link');
    for (const bad of ['..', '.', '.hidden', 'a/b', '', null]) await rejectsCode(saveDocument({ ...doc, writeFolder: bad }), VaultSaveError, 'notWritable');
    writeFileSync(join(root, 'AFile'), '');
    await rejectsCode(saveDocument({ ...doc, writeFolder: 'AFile' }), VaultSaveError, 'notWritable');
    await rejectsCode(saveDocument({ ...doc, writeFolder: 'Agent Workspace', content: 'é'.repeat(40_000) }), VaultSaveError, 'tooLarge');
    assert.equal(lstatSync(join(root, 'Agent Workspace'), { throwIfNoEntry: false }), undefined, 'an oversized save creates nothing');
    // A pre-existing link with the target file name is never followed or replaced.
    mkdirSync(join(root, 'Agent Workspace'));
    const day = new Date(doc.now());
    const stem = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}-t`;
    symlinkSync(join(outside, 'target.md'), join(root, 'Agent Workspace', `${stem}.md`));
    const saved = await saveDocument({ ...doc, writeFolder: 'Agent Workspace' });
    assert.equal(saved.path, `Agent Workspace/${stem}-2.md`);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(base).sort(), ['outside', 'vault']);
    // Suffixes are bounded.
    for (let n = 3; n <= 99; n++) writeFileSync(join(root, 'Agent Workspace', `${stem}-${n}.md`), '');
    await rejectsCode(saveDocument({ ...doc, writeFolder: 'Agent Workspace' }), VaultSaveError, 'conflict');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
