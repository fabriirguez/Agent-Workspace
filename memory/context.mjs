// Context packages assembled from approved memory only (ADR-005).
//
// A package is Markdown with fixed sections: objectives, requirements,
// decisions, open issues, recent task summaries and reviews, then research and
// references. Records relevant to the stated purpose (memory/search.mjs) are
// selected first, then records by section priority (objectives first) and
// recency. The package never exceeds `maxBytes` (UTF-8): record bodies are
// capped, records that do not fit are shortened or left out, and `truncated`
// says so. `sources` lists every record included, so the owner can trace each
// statement back to an approved record. Proposals, archived and expired
// records are never included.
//
// Record text is untrusted with respect to formatting: titles are escaped and
// bodies are quoted, so a record cannot add headings to the package.
import { join } from 'node:path';
import { redactSensitive } from '../shared/redact.mjs';
import { t } from '../i18n/en.mjs';
import { LIMITS } from '../shared/memory-contract.mjs';
import { defaultRoot } from '../workspace/paths.mjs';
import { indexRecord, newestFirst, queryTokens, score } from './search.mjs';
import { createMemoryStore } from './store.mjs';

export const SECTIONS = Object.freeze([
  Object.freeze({ key: 'objectives', types: ['objective'], base: 100 }),
  Object.freeze({ key: 'requirements', types: ['requirement'], base: 90 }),
  Object.freeze({ key: 'decisions', types: ['decision'], base: 80 }),
  Object.freeze({ key: 'issues', types: ['issue'], base: 70 }),
  Object.freeze({ key: 'recent', types: ['task-summary', 'review', 'progress'], base: 50, cap: 12 }),
  Object.freeze({ key: 'reference', types: ['research', 'reference'], base: 40 })
]);
export const RECORD_BODY_MAX = 2000;
const PARTIAL_MIN = 300;
const PURPOSE_DISPLAY_MAX = 300;
const SOURCES_MAX = 200;

export const byteLength = s => Buffer.byteLength(s, 'utf8');

/** Longest prefix of `text` with at most `max` UTF-8 bytes, cut at a code point boundary. */
export function cutBytes(text, max) {
  if (max <= 0) return '';
  if (byteLength(text) <= max) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = byteLength(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return out;
}

/** `text` within `max` bytes, with an ellipsis when it had to be cut. */
export function fitBytes(text, max) {
  if (byteLength(text) <= max) return { text, cut: false };
  return { text: cutBytes(text, max - byteLength('…')) + '…', cut: true };
}

// Text is masked (shared/redact.mjs) before it is escaped, so escaping can
// never hide a credential from the redaction.
export const escapeInline = s => redactSensitive(s).replace(/[\\`*_[\]<>#|]/g, '\\$&');
export const quote = text => redactSensitive(text).split('\n').map(line => (line.length ? `> ${line}` : '>')).join('\n');
const hashes = n => '#'.repeat(Math.min(6, n));

function recordBlock(record, level, bodyMax) {
  const tags = record.tags.length ? t('memory.context.tags', { tags: record.tags.join(', ') }) : '';
  const meta = t('memory.context.recordMeta', { type: t(`memory.types.${record.type}`), id: record.id, date: record.updatedAt.slice(0, 10) });
  const head = `${hashes(level)} ${escapeInline(record.title)}\n_${meta}${tags ? ` · ${tags}` : ''}_\n\n`;
  if (record.body.length === 0) return { text: head, cut: false };
  const body = fitBytes(record.body, bodyMax);
  return { text: `${head}${quote(body.text)}\n\n`, cut: body.cut };
}

/**
 * Renders the memory sections within `budget` bytes. `level` is the heading
 * level of the sections (records use the next level). Returns
 * { text, sources: [id…], truncated }.
 */
export function renderMemory(records, { purpose, budget, level = 2, maxSources = SOURCES_MAX }) {
  const active = records.filter(r => r.status === 'active');
  const tokens = queryTokens(purpose ?? '');
  const relevance = new Map(active.map(r => [r.id, tokens.length ? score(indexRecord(r), tokens) : 0]));
  let truncated = false;
  const candidates = [];
  const order = new Map();
  for (const section of SECTIONS) {
    let members = active
      .filter(r => section.types.includes(r.type))
      .sort((a, b) => relevance.get(b.id) - relevance.get(a.id) || newestFirst(a, b));
    if (section.cap && members.length > section.cap) {
      const kept = members.filter((r, i) => i < section.cap || relevance.get(r.id) > 0);
      if (kept.length < members.length) truncated = true;
      members = kept;
    }
    members.forEach((record, i) => {
      const rel = relevance.get(record.id);
      order.set(record.id, i);
      candidates.push({ record, section, priority: section.base + (rel > 0 ? 60 + Math.min(rel, 40) : 0) - i * 0.5 });
    });
  }
  candidates.sort((a, b) => b.priority - a.priority || newestFirst(a.record, b.record));

  const heading = section => `${hashes(level)} ${t(`memory.context.sections.${section.key}`)}\n\n`;
  const chosen = new Map(); // section key -> [{ record, text }]
  let used = 0;
  let count = 0;
  for (const { record, section } of candidates) {
    if (count >= maxSources) { truncated = true; break; }
    const headingCost = chosen.has(section.key) ? 0 : byteLength(heading(section));
    let block = recordBlock(record, level + 1, RECORD_BODY_MAX);
    if (used + headingCost + byteLength(block.text) > budget) {
      // Shorten the body until the quoted block fits, or leave the record out.
      truncated = true;
      if (record.body.length === 0) continue;
      let room = budget - used - headingCost - byteLength(recordBlock({ ...record, body: '' }, level + 1, 0).text) - 8;
      while (room >= PARTIAL_MIN) {
        block = recordBlock(record, level + 1, Math.min(room, RECORD_BODY_MAX));
        const over = used + headingCost + byteLength(block.text) - budget;
        if (over <= 0) break;
        room -= over;
      }
      if (room < PARTIAL_MIN) continue;
    }
    if (block.cut) truncated = true;
    if (!chosen.has(section.key)) chosen.set(section.key, []);
    chosen.get(section.key).push({ record, text: block.text });
    used += headingCost + byteLength(block.text);
    count += 1;
  }

  let text = '';
  const sources = [];
  for (const section of SECTIONS) {
    const entries = chosen.get(section.key);
    if (!entries) continue;
    text += heading(section);
    entries.sort((a, b) => order.get(a.record.id) - order.get(b.record.id));
    for (const entry of entries) {
      text += entry.text;
      sources.push(entry.record.id);
    }
  }
  return { text, sources, truncated };
}

/**
 * Builds a context package from records. Pure (no I/O); see memoryContext()
 * for the store-backed variant.
 */
export function assembleContext(records, { label, purpose, maxBytes = LIMITS.contextBytesDefault, now = new Date() }) {
  const limit = Math.max(1000, Math.min(Number.isInteger(maxBytes) ? maxBytes : LIMITS.contextBytesDefault, LIMITS.contextBytesMax));
  let header = `# ${escapeInline(t('memory.context.title', { project: label }))}\n\n`;
  if (purpose) header += `${t('memory.context.purpose', { purpose: escapeInline(fitBytes(purpose, PURPOSE_DISPLAY_MAX).text) })}\n\n`;
  header += `${t('memory.context.provenance', { time: now.toISOString() })}\n\n`;
  const note = `_${t('memory.context.truncatedNote')}_\n`;
  const body = renderMemory(records, { purpose, budget: limit - byteLength(header) - byteLength(note), level: 2 });
  // Context leaves the workspace (tasks, handoffs): mask credentials and paths.
  let markdown = redactSensitive(header + (body.sources.length ? body.text : `_${t('memory.context.empty')}_\n`));
  if (body.truncated) markdown += note;
  let truncated = body.truncated;
  if (byteLength(markdown) > limit) {
    markdown = cutBytes(markdown, limit);
    truncated = true;
  }
  return { markdown, bytes: byteLength(markdown), sources: body.sources.map(ref => ({ kind: 'memory', ref })), truncated };
}

/**
 * Context package of a project's approved memory, for workspace_context and
 * for tasks that include memory. Options:
 *   purpose        ranks records by relevance to this text
 *   maxBytes       1000-64000 (default 24000)
 *   label          project label for the heading (default: the id)
 *   retentionDays  the project's memory retention (default 365)
 *   store | dataDir  memory store, or the data directory to open one on
 *                  (default <AGENT_WORKSPACE_ROOT or ~/.agent-workspace>/data)
 */
export async function memoryContext(project, { purpose, maxBytes, label, retentionDays, store, dataDir, now = new Date() } = {}) {
  const memory = store ?? createMemoryStore({ dataDir: dataDir ?? join(defaultRoot(), 'data') });
  const records = memory.records(project, { retentionDays });
  return assembleContext(records, { label: label ?? project, purpose, maxBytes, now });
}
