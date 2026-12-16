// Obsidian-compatible Markdown vaults (v1.0). A vault is a plain folder of
// Markdown notes configured per project by the owner (registry
// `knowledge.vault`, relative to the home directory); Obsidian itself is not
// required.
//
// Reading:
// - the vault must be a real directory inside the home directory with no
//   symbolic link anywhere in its path;
// - the walk skips dot-entries (.obsidian, .git, .trash, ...) and symbolic
//   links, is bounded in depth, entries, Markdown files and bytes read;
// - notes are parsed for frontmatter (simple `key: value` and list forms),
//   tags, titles, [[wikilinks]] and Markdown links; links are resolved only
//   against the index (by file name, like Obsidian), never on disk;
// - a note is re-read on demand by a vault-relative path that must be in the
//   index and resolve exactly inside the vault.
//
// Writing (saveDocument): a new file <vault>/<write folder>/<date>-<slug>.md,
// created with O_EXCL (never overwriting; numeric suffix on collision). Only
// the write folder may be created; symbolic links are refused.
import { constants, existsSync } from 'node:fs';
import { redactSensitive } from '../shared/redact.mjs';
import { lstat, mkdir, open, opendir, realpath, unlink } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import { LIMITS } from '../shared/knowledge-contract.mjs';
import { cleanLine, cleanText, cut, decodeText, homeReal, readRegularFile } from './fs.mjs';

export const OBSIDIAN_APP = '/Applications/Obsidian.app';
export const INDEX_TTL_MS = 15_000;
export const DEPTH_MAX = 24;
export const ENTRIES_MAX = 100_000;
export const INDEX_READ_BYTES = LIMITS.noteBytesMax;      // per note while indexing
export const INDEX_TOTAL_BYTES = 128 * 1024 * 1024;       // per index
export const SEARCH_TEXT_CHARS = 8 * 1024;                // per note kept for search
export const SEARCH_TEXT_TOTAL = 32 * 1024 * 1024;        // per index
const TAGS_MAX = 20;
const LINKS_MAX = 200;
const FRONTMATTER_KEYS_MAX = 50;
const TAGS_RECORD_MAX = 200;
const SUMMARY_TAGS_MAX = 50;
const SNIPPET_MAX = 400;
const SAVE_SUFFIX_MAX = 99;

const TAG = /^[A-Za-z0-9_/-]{1,60}$/;
const KEY = /^[A-Za-z0-9_-]{1,60}$/;
const WRITE_FOLDER = /^[A-Za-z0-9 _.-]{1,60}$/;
const MD = /\.md$/i;

/** Presence of the Obsidian application (presence only; nothing is read or launched). */
export function detectObsidianApp(path = OBSIDIAN_APP) {
  try { return existsSync(path); } catch { return false; }
}

const validWriteFolder = f => typeof f === 'string' && WRITE_FOLDER.test(f) && !f.startsWith('.') && f.trim() === f;

/**
 * Vault state of a registry project (`knowledge.vault`). Returns
 * { state, root, writeFolder }: `root` is the canonical vault path (internal,
 * never returned by a tool) and `writeFolder` the configured write folder name
 * when it is usable.
 */
export async function detectVault(project, { home }) {
  const configured = project?.knowledge?.vault ?? null;
  const writeFolder = validWriteFolder(project?.knowledge?.vaultWriteFolder) ? project.knowledge.vaultWriteFolder : null;
  if (!configured) return { state: 'not-configured', root: null, writeFolder: null };
  const base = homeReal({ home });
  if (!base) return { state: 'unavailable', root: null, writeFolder: null };
  const lexical = join(base, configured);
  let real;
  try {
    real = await realpath(lexical);
  } catch (e) {
    return { state: e.code === 'ENOENT' ? 'missing' : 'unavailable', root: null, writeFolder: null };
  }
  if (real !== lexical || !real.startsWith(base + sep)) return { state: 'unavailable', root: null, writeFolder: null };
  try {
    if (!(await lstat(real)).isDirectory()) return { state: 'unavailable', root: null, writeFolder: null };
  } catch {
    return { state: 'unavailable', root: null, writeFolder: null };
  }
  return { state: 'available', root: real, writeFolder };
}

/** True when the write folder exists as a real directory or can be created. */
export async function writeFolderUsable(root, writeFolder) {
  if (!root || !writeFolder) return false;
  const dir = join(root, writeFolder);
  try {
    const info = await lstat(dir);
    return info.isDirectory() && (await realpath(dir)) === dir;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

// ---- Parsing ------------------------------------------------------------------

const unquote = v => {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) return s.slice(1, -1);
  return s;
};

const inlineList = v => {
  const s = v.trim();
  if (!(s.startsWith('[') && s.endsWith(']'))) return null;
  return s.slice(1, -1).split(',').map(unquote).filter(x => x.length > 0);
};

/**
 * Splits YAML-style frontmatter from the body. Supports `key: value`,
 * `key: [a, b]` and block lists (`key:` followed by `- item` lines); nested
 * maps and other YAML features are ignored. Returns { fields: Map, body }.
 */
export function parseFrontmatter(text) {
  const fields = new Map();
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { fields, body: text };
  let end = -1;
  for (let i = 1; i < Math.min(lines.length, 1000); i++) {
    const l = lines[i].trim();
    if (l === '---' || l === '...') { end = i; break; }
  }
  if (end < 0) return { fields, body: text };
  let listKey = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey !== null) {
      const v = unquote(item[1]);
      if (v.length > 0) fields.get(listKey).push(v);
      continue;
    }
    const m = /^([A-Za-z0-9_-]{1,60}):(?:\s+(.*))?$/.exec(line);
    if (!m || !KEY.test(m[1])) { if (!/^\s/.test(line)) listKey = null; continue; }
    if (fields.size >= FRONTMATTER_KEYS_MAX && !fields.has(m[1])) { listKey = null; continue; }
    const raw = (m[2] ?? '').trim();
    if (raw.length === 0) {
      fields.set(m[1], []);
      listKey = m[1];
      continue;
    }
    listKey = null;
    fields.set(m[1], inlineList(raw) ?? unquote(raw));
  }
  return { fields, body: lines.slice(end + 1).join('\n') };
}

/** Frontmatter as the contract's record: string values, lists joined. */
export function frontmatterRecord(fields) {
  const out = [];
  for (const [k, v] of fields) {
    const value = Array.isArray(v) ? v.join(', ') : v;
    out.push([k, cleanText(value, 400)]);
  }
  return Object.fromEntries(out);
}

/** Markdown without fenced code blocks and inline code spans (for tags and links). */
const stripCode = body => body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm, '').replace(/`[^`\n]*`/g, '');

const normalizeTag = raw => {
  const t = String(raw).trim().replace(/^#+/, '').replace(/\/+$/, '');
  return TAG.test(t) && /[^0-9]/.test(t) ? t : null;
};

/** Tags from frontmatter (`tags`/`tag`) and inline #tags, deduplicated case-insensitively. */
export function extractTags(fields, code) {
  const out = [];
  const seen = new Set();
  const add = raw => {
    const t = normalizeTag(raw);
    if (!t || seen.has(t.toLowerCase()) || out.length >= TAGS_MAX) return;
    seen.add(t.toLowerCase());
    out.push(t);
  };
  for (const key of ['tags', 'tag']) {
    const v = fields.get(key);
    if (Array.isArray(v)) v.forEach(add);
    else if (typeof v === 'string') v.split(/[,\s]+/).forEach(add);
  }
  for (const m of code.matchAll(/(?:^|[\s(,;])#([A-Za-z0-9_/-]{1,60})(?![A-Za-z0-9_/-])/g)) add(m[1]);
  return out;
}

/** Title: frontmatter title, else the first level-1 heading, else the file name. */
export function noteTitle(fields, code, name) {
  const fm = fields.get('title');
  if (typeof fm === 'string' && cleanLine(fm, 200)) return cleanLine(fm, 200);
  const h = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(code);
  if (h && cleanLine(h[1], 200)) return cleanLine(h[1], 200);
  return cleanLine(name, 200) || 'note';
}

/** Raw link references: { kind: 'wiki' | 'md', target }. */
export function extractLinks(code) {
  const out = [];
  for (const m of code.matchAll(/!?\[\[([^\[\]\n]{1,400})\]\]/g)) {
    const target = m[1].split('|')[0].split('#')[0].trim();
    if (target.length > 0) out.push({ kind: 'wiki', target });
    if (out.length >= LINKS_MAX * 2) return out;
  }
  for (const m of code.matchAll(/\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+"[^"\n]*")?\s*\)/g)) {
    let href = m[1].startsWith('<') ? m[1].slice(1, -1) : m[1];
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith('#') || href.startsWith('/')) continue;
    href = href.split('#')[0].split('?')[0];
    try { href = decodeURIComponent(href); } catch { continue; }
    if (MD.test(href)) out.push({ kind: 'md', target: href });
    if (out.length >= LINKS_MAX * 2) return out;
  }
  return out;
}

const collapse = s => s.replace(/\s+/g, ' ').trim();

// ---- Index ---------------------------------------------------------------------

const baseName = path => path.slice(path.lastIndexOf('/') + 1).replace(MD, '');
const dirName = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * Resolves a wikilink target like Obsidian, case-insensitively: a target with
 * a folder matches that path (from the vault root, else as a path suffix); a
 * bare name matches notes with that file name, preferring the source note's
 * folder, then the shortest path.
 */
function resolveWiki(index, from, target) {
  let t = target.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (MD.test(t)) t = t.replace(MD, '');
  if (t.length === 0) return null;
  const name = t.slice(t.lastIndexOf('/') + 1).toLowerCase();
  let candidates = index.byName.get(name) ?? [];
  if (t.includes('/')) {
    const exact = index.byLowerPath.get(`${t.toLowerCase()}.md`);
    if (exact) return exact;
    const suffix = `/${t.toLowerCase()}.md`;
    candidates = candidates.filter(p => `/${p.toLowerCase()}`.endsWith(suffix));
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const here = dirName(from);
  return [...candidates].sort((a, b) =>
    (dirName(a) === here ? 0 : 1) - (dirName(b) === here ? 0 : 1) || a.length - b.length || (a < b ? -1 : 1))[0];
}

/** Resolves a relative Markdown link against the source note's folder, inside the vault. */
function resolveMarkdown(index, from, href) {
  const joined = posix.normalize(posix.join(dirName(from) || '.', href.replace(/\\/g, '/')));
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) return null;
  return index.byPath.has(joined) ? joined : index.byLowerPath.get(joined.toLowerCase()) ?? null;
}

async function walk(root, { filesMax, signal }) {
  const files = [];
  let entries = 0;
  let truncated = false;
  const stack = [['', 0]];
  while (stack.length > 0) {
    if (signal?.aborted) throw new Error('aborted');
    const [rel, depth] = stack.pop();
    let dir;
    try { dir = await opendir(rel ? join(root, rel) : root); } catch { continue; }
    const subdirs = [];
    try {
      for await (const d of dir) {
        if (++entries > ENTRIES_MAX) { truncated = true; break; }
        if (d.name.startsWith('.') || /[\u0000-\u001f\u007f]/.test(d.name)) continue;
        const path = rel ? `${rel}/${d.name}` : d.name;
        if (d.isSymbolicLink()) continue;
        if (d.isDirectory()) {
          if (depth + 1 < DEPTH_MAX) subdirs.push(path);
          else truncated = true;
        } else if (d.isFile() && MD.test(d.name) && path.length <= 400) {
          if (files.length >= filesMax) { truncated = true; continue; }
          files.push(path);
        }
      }
    } finally {
      try { await dir.close(); } catch { /* already closed */ }
    }
    if (entries > ENTRIES_MAX) break;
    subdirs.sort().reverse().forEach(p => stack.push([p, depth + 1]));
  }
  files.sort();
  return { files, truncated };
}

/**
 * Builds the index of a vault root. Returns
 * { root, notes, byPath, byLowerPath, byName, backlinks, tags, indexedAt, truncated }.
 */
export async function buildIndex(root, { filesMax = LIMITS.vaultFilesMax, now = () => Date.now(), signal } = {}) {
  const { files, truncated: walkTruncated } = await walk(root, { filesMax, signal });
  let truncated = walkTruncated;
  let bytesLeft = INDEX_TOTAL_BYTES;
  let searchLeft = SEARCH_TEXT_TOTAL;
  const notes = [];
  for (const path of files) {
    if (signal?.aborted) throw new Error('aborted');
    const name = baseName(path);
    let data = null;
    if (bytesLeft > 0) {
      try {
        data = await readRegularFile(join(root, path), Math.min(INDEX_READ_BYTES, bytesLeft), { truncate: true });
      } catch {
        continue; // vanished, replaced by a link or unreadable: not indexed
      }
      bytesLeft -= data.buffer.length;
    } else {
      truncated = true;
      try {
        const info = await lstat(join(root, path));
        if (!info.isFile()) continue;
        data = { buffer: Buffer.alloc(0), size: info.size, mtimeMs: info.mtimeMs, truncated: info.size > 0 };
      } catch { continue; }
    }
    const text = decodeText(data.buffer, data.truncated);
    const { fields, body } = parseFrontmatter(text);
    const code = stripCode(body);
    const search = cut(collapse(cleanText(body, SEARCH_TEXT_CHARS * 2)), Math.min(SEARCH_TEXT_CHARS, Math.max(0, searchLeft)));
    searchLeft -= search.length;
    notes.push({
      path,
      name,
      title: noteTitle(fields, code, name),
      tags: extractTags(fields, code),
      mtimeMs: data.mtimeMs,
      bytes: data.size,
      text: search,
      rawLinks: extractLinks(code),
      links: []
    });
  }
  const index = { root, notes, byPath: new Map(), byLowerPath: new Map(), byName: new Map(), backlinks: new Map(), tags: new Map(), indexedAt: new Date(now()).toISOString(), truncated };
  for (const n of notes) {
    index.byPath.set(n.path, n);
    if (!index.byLowerPath.has(n.path.toLowerCase())) index.byLowerPath.set(n.path.toLowerCase(), n.path);
    const key = n.name.toLowerCase();
    if (!index.byName.has(key)) index.byName.set(key, []);
    index.byName.get(key).push(n.path);
  }
  for (const n of notes) {
    const links = new Set();
    for (const l of n.rawLinks) {
      if (links.size >= LINKS_MAX) break;
      const target = l.kind === 'wiki' ? resolveWiki(index, n.path, l.target) : resolveMarkdown(index, n.path, l.target);
      if (target && target !== n.path) links.add(target);
    }
    n.links = [...links];
    delete n.rawLinks;
    for (const target of n.links) {
      if (!index.backlinks.has(target)) index.backlinks.set(target, new Set());
      index.backlinks.get(target).add(n.path);
    }
    for (const tag of n.tags) {
      const k = tag.toLowerCase();
      const entry = index.tags.get(k) ?? { tag, count: 0 };
      entry.count += 1;
      index.tags.set(k, entry);
    }
  }
  return index;
}

/** Index cache per vault root with a short TTL and single flight. */
export function createVaultIndexer({ ttlMs = INDEX_TTL_MS, now = () => Date.now(), filesMax = LIMITS.vaultFilesMax } = {}) {
  const cache = new Map(); // root -> { at, promise }
  return {
    index(root, { signal } = {}) {
      const hit = cache.get(root);
      if (hit && now() - hit.at < ttlMs) return hit.promise;
      const promise = buildIndex(root, { filesMax, now, signal });
      cache.set(root, { at: now(), promise });
      promise.catch(() => { if (cache.get(root)?.promise === promise) cache.delete(root); });
      return promise;
    },
    invalidate(root) { cache.delete(root); }
  };
}

// ---- Views ---------------------------------------------------------------------

const snippetOf = (text, at = -1) => {
  if (at < 0) return cut(text, SNIPPET_MAX);
  const start = Math.max(0, at - 160);
  return cut((start > 0 ? '…' : '') + text.slice(start), SNIPPET_MAX);
};

const summaryOf = (n, snippet = snippetOf(n.text)) => ({
  path: n.path,
  title: redactSensitive(n.title),
  tags: n.tags,
  modifiedAt: new Date(n.mtimeMs).toISOString(),
  bytes: n.bytes,
  snippet: cleanText(redactSensitive(snippet), SNIPPET_MAX)
});

const recent = notes => [...notes].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));

const tagsRecord = (index, max) => Object.fromEntries(
  [...index.tags.values()].sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : 1)).slice(0, max).map(e => [e.tag, e.count])
);

/** Ranked search over titles, tags, paths and the indexed text. */
export function searchNotes(index, query, limit) {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean).slice(0, 12);
  if (words.length === 0) return [];
  const scored = [];
  for (const n of index.notes) {
    const title = n.title.toLowerCase();
    const text = n.text.toLowerCase();
    const tags = n.tags.map(t => t.toLowerCase());
    const path = n.path.toLowerCase();
    let score = 0;
    if (title === q) score += 100;
    else if (title.includes(q)) score += 50;
    let at = -1;
    for (const w of words) {
      if (title.includes(w)) score += 20;
      if (tags.some(t => t === w || t === w.replace(/^#/, '') || t.startsWith(`${w}/`))) score += 15;
      if (path.includes(w)) score += 5;
      const i = text.indexOf(w);
      if (i >= 0) {
        if (at < 0) at = i;
        let count = 0;
        for (let j = i; j >= 0 && count < 10; j = text.indexOf(w, j + w.length)) count += 1;
        score += 2 * count;
      }
    }
    if (score > 0) scored.push([score, n, at]);
  }
  scored.sort((a, b) => b[0] - a[0] || b[1].mtimeMs - a[1].mtimeMs || (a[1].path < b[1].path ? -1 : 1));
  return scored.slice(0, limit).map(([, n, at]) => summaryOf(n, snippetOf(n.text, at)));
}

export class VaultQueryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'VaultQueryError';
    this.code = code; // 'queryRequired' | 'noteRequired' | 'noteNotFound'
  }
}

/** Runs a vault view. Returns { notes, note, tags }; `note` is filled by readNote. */
export async function queryVault(index, { view = 'summary', query, note, limit = 20 } = {}) {
  limit = Math.min(Math.max(1, limit), LIMITS.notesMax);
  switch (view) {
    case 'summary':
      return { notes: recent(index.notes).slice(0, limit).map(n => summaryOf(n)), note: null, tags: tagsRecord(index, SUMMARY_TAGS_MAX) };
    case 'recent':
      return { notes: recent(index.notes).slice(0, limit).map(n => summaryOf(n)), note: null, tags: null };
    case 'search':
      if (typeof query !== 'string' || query.trim().length === 0) throw new VaultQueryError('queryRequired');
      return { notes: searchNotes(index, query, limit), note: null, tags: null };
    case 'tags': {
      const tags = tagsRecord(index, TAGS_RECORD_MAX);
      if (typeof query !== 'string' || query.trim().length === 0) return { notes: [], note: null, tags };
      const want = query.trim().replace(/^#/, '').toLowerCase();
      const notes = recent(index.notes.filter(n => n.tags.some(t => t.toLowerCase() === want || t.toLowerCase().startsWith(`${want}/`))));
      return { notes: notes.slice(0, limit).map(n => summaryOf(n)), note: null, tags };
    }
    case 'note':
      if (typeof note !== 'string') throw new VaultQueryError('noteRequired');
      return { notes: [], note: await readNote(index, note), tags: null };
    default:
      return { notes: [], note: null, tags: null };
  }
}

/**
 * Reads one note by its vault-relative path. The path must be in the index
 * (so it was found by the bounded walk, without links or dot-folders) and
 * must still resolve exactly inside the vault; the file is opened without
 * following links and read up to LIMITS.noteBytesMax.
 */
export async function readNote(index, path) {
  const n = index.byPath.get(path);
  if (!n || path.split('/').some(s => s.startsWith('.'))) throw new VaultQueryError('noteNotFound');
  const lexical = join(index.root, path);
  let data;
  try {
    if ((await realpath(lexical)) !== lexical) throw new VaultQueryError('noteNotFound');
    data = await readRegularFile(lexical, LIMITS.noteBytesMax, { truncate: true });
  } catch {
    throw new VaultQueryError('noteNotFound');
  }
  const text = decodeText(data.buffer, data.truncated);
  const { fields, body } = parseFrontmatter(text);
  const backlinks = [...(index.backlinks.get(path) ?? [])].sort().slice(0, LINKS_MAX);
  return {
    ...summaryOf(n),
    modifiedAt: new Date(data.mtimeMs).toISOString(),
    bytes: data.size,
    // Notes are the owner's data, but credentials, ids and home paths in them
    // are masked before they reach the model (best effort, shared/redact.mjs).
    frontmatter: Object.fromEntries(Object.entries(frontmatterRecord(fields)).map(([k, v]) => [k, redactSensitive(v)])),
    content: cleanText(redactSensitive(body), LIMITS.noteBytesMax),
    truncated: data.truncated,
    links: n.links.slice(0, LINKS_MAX),
    backlinks
  };
}

// ---- Saving --------------------------------------------------------------------

export class VaultSaveError extends Error {
  constructor(code) {
    super(code);
    this.name = 'VaultSaveError';
    this.code = code; // 'notWritable' | 'tooLarge' | 'conflict' | 'failed'
  }
}

/** File-name slug of a title: lowercase ASCII words joined by "-", at most 60 characters. */
export function slugify(title) {
  const s = String(title).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return s.length > 0 ? s : 'note';
}

const localDate = ms => {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** The Markdown text of a saved document: frontmatter (title, kind, source task, created time) and the content. */
export function documentText({ title, kind, source, createdAt, content }) {
  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    `kind: ${kind}`,
    `source_task: ${source ?? 'null'}`,
    `created: ${createdAt}`,
    'generator: agent-workspace',
    '---',
    '',
    content.endsWith('\n') ? content : `${content}\n`
  ].join('\n');
}

/**
 * Creates <root>/<writeFolder>/<YYYY-MM-DD>-<slug>[-N].md with O_EXCL. The
 * write folder is created (one level, mode 0700) when missing; any symbolic
 * link in the way refuses the save. Returns { path, bytes, createdAt } with a
 * vault-relative path.
 */
export async function saveDocument({ root, writeFolder, kind, title, content, source = null, now = () => Date.now(), bytesMax = LIMITS.saveBytesMax }) {
  if (!root || !validWriteFolder(writeFolder)) throw new VaultSaveError('notWritable');
  if (Buffer.byteLength(content, 'utf8') > bytesMax) throw new VaultSaveError('tooLarge');
  const dir = join(root, writeFolder);
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw new VaultSaveError('notWritable');
  }
  const checkDir = async () => {
    try {
      const info = await lstat(dir);
      return info.isDirectory() && (await realpath(dir)) === dir;
    } catch {
      return false;
    }
  };
  if (!(await checkDir())) throw new VaultSaveError('notWritable');
  const at = now();
  const createdAt = new Date(at).toISOString();
  const text = documentText({ title: cleanLine(title, 160) || 'Untitled', kind, source, createdAt, content: cleanText(content, LIMITS.saveBytesMax) });
  const buffer = Buffer.from(text, 'utf8');
  const stem = `${localDate(at)}-${slugify(title)}`;
  for (let n = 1; n <= SAVE_SUFFIX_MAX; n++) {
    const name = n === 1 ? `${stem}.md` : `${stem}-${n}.md`;
    const file = join(dir, name);
    let handle;
    try {
      handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw new VaultSaveError(e.code === 'ELOOP' ? 'notWritable' : 'failed');
    }
    try {
      await handle.writeFile(buffer);
    } catch {
      await handle.close().catch(() => {});
      await unlink(file).catch(() => {});
      throw new VaultSaveError('failed');
    }
    await handle.close();
    // The folder was checked before the file was created; check again, so a
    // folder swapped for a link in between is detected and the file removed.
    if (!(await checkDir())) {
      await unlink(file).catch(() => {});
      throw new VaultSaveError('notWritable');
    }
    return { path: `${writeFolder}/${name}`, bytes: buffer.length, createdAt };
  }
  throw new VaultSaveError('conflict');
}

