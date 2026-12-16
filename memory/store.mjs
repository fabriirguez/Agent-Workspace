// Project memory store (ADR-005, "Knowledge and memory").
//
// Memory holds explicitly approved project knowledge only. The model can
// create proposals; records are created, edited, archived and deleted only by
// the owner (panel app-only tool, admin CLI) or by an owner-approved import.
// Nothing here reads transcripts, tool output or hook telemetry.
//
// Layout and file safety: memory/files.mjs. Every write runs under the
// project's lock file, reads the current documents, applies the change and
// replaces the documents atomically; every operation appends an audit entry
// (time, operation, id, source; never titles, bodies or tags).
//
// Identifiers: "M-" (records) or "P-" (proposals) followed by 8 base32
// characters (40 random bits), unique within the project.
//
// Duplicates: the content hash is SHA-256 of the normalized title and body
// (Unicode NFKC, lower case, collapsed white space; type and tags are not
// part of it). A proposal whose content matches an active record reports it
// in `duplicateOf`; approving it returns that record instead of creating a
// second one. Proposing content identical to a pending proposal returns the
// pending proposal. Adding, editing or restoring a record so that it matches
// another active record is refused.
//
// Retention (the project's memory.retentionDays, 1-3650, default 365):
//   - archived records whose last update is older than the retention period,
//   - active "task-summary" and "progress" records not updated within it,
//   - pending proposals created before it
// are expired. Expired items are excluded from every read and from context
// packages, and are purged (audited as "purge", source "retention") on the
// next write to the project. Active objectives, decisions, requirements,
// research, reviews, issues and references persist until the owner archives
// or deletes them.
//
// Bounds: 5000 records (active and archived) and 100 pending proposals per
// project; files larger than the read bounds are refused as unsafe.
import { createHash, randomBytes } from 'node:crypto';
import { redactSensitive } from '../shared/redact.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod/v4';
import { MEMORY_ID, PROPOSAL_ID } from '../shared/common-contract.mjs';
import { LIMITS, MEMORY_TYPES, MemoryRecord, Proposal } from '../shared/memory-contract.mjs';
import { PROJECT_ID } from '../shared/projects.mjs';
import { rank } from './search.mjs';
import {
  MemoryError, appendAudit, auditFile, ensureMemoryDir, fileStamp, memoryDir, memoryDirState, proposalsFile, readAudit,
  readJson, recordsFile, removeFile, tryLock, unlock, writeAtomic
} from './files.mjs';

export { MemoryError };

export const STORE_LIMITS = Object.freeze({
  recordsMax: 5000,
  pendingMax: LIMITS.pendingMax,
  recordsFileBytes: 48 * 1024 * 1024,
  proposalsFileBytes: 2 * 1024 * 1024,
  auditRotateBytes: 1024 * 1024,
  lockTimeoutMs: 3000
});
export const DEFAULT_RETENTION_DAYS = 365;
export const EPHEMERAL_TYPES = Object.freeze(['task-summary', 'progress']);
export const AUDIT_SOURCES = Object.freeze(['panel', 'model', 'task', 'import', 'admin', 'retention']);
const SCHEMA = 1;
const DAY_MS = 86_400_000;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const RecordsDocument = z.strictObject({ schema: z.literal(SCHEMA), records: z.array(MemoryRecord) });
const ProposalsDocument = z.strictObject({ schema: z.literal(SCHEMA), proposals: z.array(Proposal) });
const Fields = MemoryRecord.pick({ type: true, title: true, body: true, tags: true });

/** Random identifier with the given prefix: 8 base32 characters from 40 random bits. */
export function newId(prefix, taken = new Set()) {
  for (;;) {
    const bytes = randomBytes(5);
    let bits = 0n;
    for (const b of bytes) bits = (bits << 8n) | BigInt(b);
    let out = '';
    for (let i = 7; i >= 0; i--) out += BASE32[Number((bits >> BigInt(i * 5)) & 31n)];
    const id = `${prefix}-${out}`;
    if (!taken.has(id)) return id;
  }
}

const normalize = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
/** Content hash used for duplicate detection (title and body only). */
export const contentHash = ({ title, body }) => createHash('sha256').update(`${normalize(title)}\n${normalize(body)}`).digest('hex');

const uniqueTags = tags => [...new Set(tags ?? [])];

function retentionCutoff(now, days) {
  const d = Number.isInteger(days) && days >= 1 && days <= 3650 ? days : DEFAULT_RETENTION_DAYS;
  return now.getTime() - d * DAY_MS;
}

export const recordExpired = (record, cutoff) =>
  (record.status === 'archived' || EPHEMERAL_TYPES.includes(record.type)) && Date.parse(record.updatedAt) < cutoff;
export const proposalExpired = (proposal, cutoff) => Date.parse(proposal.createdAt) < cutoff;

function checkProject(project) {
  if (typeof project !== 'string' || !PROJECT_ID.test(project)) throw new MemoryError('project');
}

function validFields(fields) {
  const parsed = Fields.safeParse({ type: fields.type, title: fields.title, body: fields.body, tags: uniqueTags(fields.tags) });
  if (!parsed.success) throw new MemoryError('invalid');
  return parsed.data;
}

/**
 * Creates a store for one data directory (<root>/data). Options:
 *   now()            clock (tests)
 *   limits           overrides of STORE_LIMITS (tests)
 */
export function createMemoryStore({ dataDir, now = () => new Date(), limits = {} } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.startsWith('/')) throw new TypeError('dataDir must be an absolute path');
  const L = { ...STORE_LIMITS, ...limits };
  const cache = new Map(); // file -> { stamp, value }

  function cached(file, maxBytes, schema, key) {
    const stamp = fileStamp(file);
    if (stamp === null) return [];
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp) return hit.value;
    const json = readJson(file, maxBytes);
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new MemoryError('corrupt');
    const value = parsed.data[key];
    if (new Set(value.map(x => x.id)).size !== value.length) throw new MemoryError('corrupt');
    cache.set(file, { stamp, value });
    return value;
  }

  /** Current documents of a project; empty when the directory does not exist. */
  function readState(project) {
    checkProject(project);
    if (memoryDirState(dataDir, project) === 'missing') return { records: [], proposals: [] };
    const dir = memoryDir(dataDir, project);
    return {
      records: cached(recordsFile(dir), L.recordsFileBytes, RecordsDocument, 'records'),
      proposals: cached(proposalsFile(dir), L.proposalsFileBytes, ProposalsDocument, 'proposals')
    };
  }

  /** Non-expired view of a project's documents. */
  function view(project, retentionDays) {
    const cutoff = retentionCutoff(now(), retentionDays);
    const state = readState(project);
    return {
      records: state.records.filter(r => !recordExpired(r, cutoff)),
      proposals: state.proposals.filter(p => !proposalExpired(p, cutoff))
    };
  }

  async function withLock(dir, fn) {
    const deadline = Date.now() + L.lockTimeoutMs;
    while (!tryLock(dir)) {
      if (Date.now() >= deadline) throw new MemoryError('locked');
      await sleep(15);
    }
    try {
      return fn();
    } finally {
      unlock(dir);
    }
  }

  /**
   * Runs `fn(tx)` under the project lock on fresh copies of the documents,
   * after purging expired items. `tx` carries records, proposals, audit and
   * the time; documents are written only when `fn` returns without throwing.
   */
  async function transaction(project, { retentionDays, source }, fn) {
    checkProject(project);
    if (!AUDIT_SOURCES.includes(source)) throw new MemoryError('invalid');
    const dir = ensureMemoryDir(dataDir, project);
    return withLock(dir, () => {
      fileStamp(auditFile(dir)); // refuses a linked or special audit log before anything is written
      const at = now();
      const iso = at.toISOString();
      const current = readState(project);
      const tx = {
        at: iso,
        records: current.records.map(r => ({ ...r, tags: [...r.tags], source: { ...r.source } })),
        proposals: current.proposals.map(p => ({ ...p, tags: [...p.tags], source: { ...p.source } })),
        audit: [],
        dirtyRecords: false,
        dirtyProposals: false,
        log(op, id, extra = {}) { this.audit.push({ at: iso, op, id, source, ...extra }); }
      };
      const cutoff = retentionCutoff(at, retentionDays);
      const keptRecords = [];
      for (const r of tx.records) {
        if (recordExpired(r, cutoff)) tx.audit.push({ at: iso, op: 'purge', id: r.id, source: 'retention' });
        else keptRecords.push(r);
      }
      const keptProposals = [];
      for (const p of tx.proposals) {
        if (proposalExpired(p, cutoff)) tx.audit.push({ at: iso, op: 'purge', id: p.id, source: 'retention' });
        else keptProposals.push(p);
      }
      tx.dirtyRecords = keptRecords.length !== tx.records.length;
      tx.dirtyProposals = keptProposals.length !== tx.proposals.length;
      tx.records = keptRecords;
      tx.proposals = keptProposals;
      const result = fn(tx);
      // Documents are checked against the size the reader accepts before
      // anything is written: an accepted change can never make the store
      // unreadable (review finding 6). Nothing is written when one is too big.
      let recordsText = null;
      let proposalsText = null;
      if (tx.dirtyRecords) {
        recordsText = JSON.stringify(RecordsDocument.parse({ schema: SCHEMA, records: tx.records })) + '\n';
        if (Buffer.byteLength(recordsText) > L.recordsFileBytes) throw new MemoryError('full');
      }
      if (tx.dirtyProposals) {
        proposalsText = JSON.stringify(ProposalsDocument.parse({ schema: SCHEMA, proposals: tx.proposals })) + '\n';
        if (Buffer.byteLength(proposalsText) > L.proposalsFileBytes) throw new MemoryError('pending-full');
      }
      if (recordsText !== null) writeAtomic(recordsFile(dir), recordsText);
      if (proposalsText !== null) writeAtomic(proposalsFile(dir), proposalsText);
      appendAudit(dir, tx.audit, L.auditRotateBytes);
      return result;
    });
  }

  const activeDuplicate = (records, hash, exceptId = null) =>
    records.find(r => r.status === 'active' && r.id !== exceptId && contentHash(r) === hash) ?? null;
  const allIds = tx => new Set([...tx.records.map(r => r.id), ...tx.proposals.map(p => p.id)]);

  function createRecord(tx, fields, sourceRef) {
    if (tx.records.length >= L.recordsMax) throw new MemoryError('full');
    const record = MemoryRecord.parse({
      id: newId('M', allIds(tx)), ...fields, source: sourceRef, status: 'active', createdAt: tx.at, updatedAt: tx.at
    });
    tx.records.push(record);
    tx.dirtyRecords = true;
    return record;
  }

  function findRecord(tx, id) {
    if (typeof id !== 'string' || !MEMORY_ID.test(id)) throw new MemoryError('invalid');
    const record = tx.records.find(r => r.id === id);
    if (!record) throw new MemoryError('not-found');
    return record;
  }

  function takeProposal(tx, id) {
    if (typeof id !== 'string' || !PROPOSAL_ID.test(id)) throw new MemoryError('invalid');
    const index = tx.proposals.findIndex(p => p.id === id);
    if (index < 0) throw new MemoryError('proposal-not-found');
    const [proposal] = tx.proposals.splice(index, 1);
    tx.dirtyProposals = true;
    return proposal;
  }

  const totalsOf = records => Object.fromEntries(MEMORY_TYPES.map(type => [type, records.filter(r => r.type === type && r.status === 'active').length]));

  return {
    dataDir,
    limits: L,

    /** Records (ranked by `query`), totals of active records per type and pending proposals. */
    list(project, { query, type, includeArchived = false, limit = 30, retentionDays } = {}) {
      const { records, proposals } = view(project, retentionDays);
      const candidates = records.filter(r => (includeArchived || r.status === 'active') && (!type || r.type === type));
      const ranked = rank(candidates, query);
      const bounded = Math.max(1, Math.min(limit, LIMITS.listMax));
      return {
        records: ranked.slice(0, bounded).map(e => e.record),
        truncated: ranked.length > bounded,
        totals: totalsOf(records),
        pending: [...proposals].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, LIMITS.pendingMax)
      };
    },

    /** Non-expired records (active and archived) of a project. */
    records(project, { retentionDays } = {}) {
      return view(project, retentionDays).records;
    },

    /** Non-expired pending proposals of a project. */
    proposals(project, { retentionDays } = {}) {
      return view(project, retentionDays).proposals;
    },

    /**
     * Creates a pending proposal ({ type, title, body, tags, task }). `source`
     * is the proposer: 'model' or 'task'.
     */
    async propose(project, input, { source = 'model', retentionDays } = {}) {
      if (source !== 'model' && source !== 'task') throw new MemoryError('invalid');
      // Proposals come from the model or a provider: credentials, ids and home
      // paths are masked before anything is stored (best effort).
      const fields = validFields({ ...input, title: redactSensitive(input?.title), body: redactSensitive(input?.body) });
      if (fields.body.length === 0) throw new MemoryError('invalid');
      const task = input.task ?? null;
      return transaction(project, { retentionDays, source }, tx => {
        const hash = contentHash(fields);
        const pending = tx.proposals.find(p => contentHash(p) === hash);
        if (pending) {
          tx.log('propose', pending.id, { repeated: true });
          return pending;
        }
        if (tx.proposals.length >= L.pendingMax) throw new MemoryError('pending-full');
        const duplicate = activeDuplicate(tx.records, hash);
        const proposal = Proposal.parse({
          id: newId('P', allIds(tx)), ...fields, source: { kind: source, task }, createdAt: tx.at, duplicateOf: duplicate?.id ?? null
        });
        tx.proposals.push(proposal);
        tx.dirtyProposals = true;
        tx.log('propose', proposal.id);
        return proposal;
      });
    },

    /**
     * Approves a proposal, optionally with owner edits (type, title, body,
     * tags). When an active record already holds the same content, that
     * record is returned and no second record is created.
     */
    async approve(project, proposalId, edits = {}, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const proposal = takeProposal(tx, proposalId);
        const fields = validFields({
          type: edits.type ?? proposal.type, title: edits.title ?? proposal.title, body: edits.body ?? proposal.body, tags: edits.tags ?? proposal.tags
        });
        const duplicate = activeDuplicate(tx.records, contentHash(fields));
        if (duplicate) {
          tx.log('approve', duplicate.id, { proposal: proposal.id, duplicate: true });
          return duplicate;
        }
        const record = createRecord(tx, fields, { kind: proposal.source.kind, task: proposal.source.task });
        tx.log('approve', record.id, { proposal: proposal.id });
        return record;
      });
    },

    async reject(project, proposalId, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const proposal = takeProposal(tx, proposalId);
        tx.log('reject', proposal.id);
        return null;
      });
    },

    /** Adds a record written by the owner ({ type, title, body, tags }). */
    async add(project, input, { source = 'panel', retentionDays } = {}) {
      const fields = validFields(input);
      return transaction(project, { retentionDays, source }, tx => {
        if (activeDuplicate(tx.records, contentHash(fields))) throw new MemoryError('duplicate');
        const record = createRecord(tx, fields, { kind: 'panel', task: null });
        tx.log('add', record.id);
        return record;
      });
    },

    /** Edits a record's type, title, body or tags. */
    async update(project, id, patch, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const record = findRecord(tx, id);
        const fields = validFields({
          type: patch.type ?? record.type, title: patch.title ?? record.title, body: patch.body ?? record.body, tags: patch.tags ?? record.tags
        });
        if (record.status === 'active' && activeDuplicate(tx.records, contentHash(fields), record.id)) throw new MemoryError('duplicate');
        Object.assign(record, fields, { updatedAt: tx.at });
        tx.dirtyRecords = true;
        tx.log('update', record.id);
        return MemoryRecord.parse(record);
      });
    },

    async archive(project, id, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const record = findRecord(tx, id);
        if (record.status !== 'archived') {
          record.status = 'archived';
          record.updatedAt = tx.at;
          tx.dirtyRecords = true;
        }
        tx.log('archive', record.id);
        return MemoryRecord.parse(record);
      });
    },

    async restore(project, id, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const record = findRecord(tx, id);
        if (record.status !== 'active') {
          if (activeDuplicate(tx.records, contentHash(record), record.id)) throw new MemoryError('duplicate');
          record.status = 'active';
          record.updatedAt = tx.at;
          tx.dirtyRecords = true;
        }
        tx.log('restore', record.id);
        return MemoryRecord.parse(record);
      });
    },

    async remove(project, id, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        const record = findRecord(tx, id);
        tx.records = tx.records.filter(r => r !== record);
        tx.dirtyRecords = true;
        tx.log('delete', record.id);
        return null;
      });
    },

    /**
     * Plans an import of portable records ({ type, title, body, tags, status,
     * createdAt, updatedAt }) without writing: counts the records that would
     * be added and those skipped as duplicates of active records (or of each
     * other), and checks the record bound.
     */
    planImport(project, items, { retentionDays } = {}) {
      const { records } = view(project, retentionDays);
      const cutoff = retentionCutoff(now(), retentionDays);
      const seen = new Set(records.filter(r => r.status === 'active').map(contentHash));
      let added = 0;
      let skipped = 0;
      for (const item of items) {
        const hash = contentHash(item);
        if (recordExpired({ ...item, status: item.status === 'archived' ? 'archived' : 'active' }, cutoff)) { skipped += 1; continue; }
        if (seen.has(hash)) { skipped += 1; continue; }
        if (item.status !== 'archived') seen.add(hash);
        added += 1;
      }
      return { added, skipped, fits: records.length + added <= L.recordsMax };
    },

    /**
     * Imports portable records as new records with source "import" and new
     * identifiers. Duplicates of active records are skipped. All or nothing.
     */
    async importRecords(project, items, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        let added = 0;
        let skipped = 0;
        const cutoff = retentionCutoff(new Date(tx.at), retentionDays);
        for (const item of items) {
          const fields = validFields(item);
          const hash = contentHash(fields);
          if (tx.records.some(r => r.status === 'active' && contentHash(r) === hash)) { skipped += 1; continue; }
          if (tx.records.length >= L.recordsMax) throw new MemoryError('full');
          const status = item.status === 'archived' ? 'archived' : 'active';
          const createdAt = new Date(Date.parse(item.createdAt)).toISOString();
          const updatedAt = new Date(Date.parse(item.updatedAt)).toISOString();
          const record = MemoryRecord.parse({
            id: newId('M', allIds(tx)), ...fields, source: { kind: 'import', task: null }, status, createdAt, updatedAt
          });
          if (recordExpired(record, cutoff)) { skipped += 1; continue; }
          tx.records.push(record);
          tx.dirtyRecords = true;
          tx.log('import', record.id);
          added += 1;
        }
        return { added, skipped };
      });
    },

    /** Non-expired records for a portable export; the export is audited. */
    async exportRecords(project, { source = 'panel', retentionDays } = {}) {
      return transaction(project, { retentionDays, source }, tx => {
        tx.log('export', null, { count: tx.records.length });
        return tx.records.map(r => MemoryRecord.parse(r));
      });
    },

    /** Deletes every record and proposal of a project; the audit log is kept. */
    async deleteAll(project, { source = 'admin' } = {}) {
      checkProject(project);
      if (memoryDirState(dataDir, project) === 'missing') return { records: 0, proposals: 0 };
      return transaction(project, { retentionDays: 3650, source }, tx => {
        const counts = { records: tx.records.length, proposals: tx.proposals.length };
        const dir = memoryDir(dataDir, project);
        removeFile(recordsFile(dir));
        removeFile(proposalsFile(dir));
        cache.delete(recordsFile(dir));
        cache.delete(proposalsFile(dir));
        tx.records = [];
        tx.proposals = [];
        tx.dirtyRecords = false;
        tx.dirtyProposals = false;
        tx.log('delete-all', null, counts);
        return counts;
      });
    },

    /** Audit entries of a project, oldest first. */
    audit(project) {
      checkProject(project);
      if (memoryDirState(dataDir, project) === 'missing') return [];
      return readAudit(memoryDir(dataDir, project), L.auditRotateBytes * 4);
    }
  };
}
