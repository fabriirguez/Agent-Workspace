// Provider results: the JSON Schema given to the providers, and the
// normalization of what they return.
//
// Provider output is untrusted data. It is reduced to the contract's
// TaskResult: known fields only, control characters removed, every text and
// list bounded (`truncated` reports any cut), absolute paths of the machine
// redacted from free text, and every evidence path normalized to a path
// relative to the project root and checked to exist there as a regular file
// (`verified`), without opening or returning the file. Evidence that cannot
// be expressed as a relative path inside the root (absolute paths elsewhere,
// "..", links that resolve outside) is reported as not verified or dropped.
import { posix } from 'node:path';
import { redactSecrets } from '../shared/redact.mjs';
import { artifactPresence } from '../core.mjs';
import { RelativePath } from '../shared/common-contract.mjs';
import { LIMITS, RESULT_STATUSES, SEVERITIES, TaskResult } from '../shared/tasks-contract.mjs';
import { t } from '../i18n/en.mjs';

/** Result schema for `claude --json-schema` and `codex exec --output-schema`. */
export const RESULT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary', 'findings'],
  properties: {
    status: { type: 'string', enum: [...RESULT_STATUSES], description: 'succeeded when the task was done, partial when only part of it, failed when it could not be done' },
    summary: { type: 'string', description: 'Concise answer to the task, in plain text or Markdown' },
    findings: {
      type: 'array',
      description: 'Individual findings, each supported by evidence',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'detail', 'severity', 'evidence'],
        properties: {
          title: { type: 'string' },
          detail: { type: 'string' },
          severity: { type: 'string', enum: [...SEVERITIES] },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['file', 'lines'],
              properties: {
                file: { type: 'string', description: 'Path relative to the working directory' },
                lines: { type: ['string', 'null'], description: 'Line range such as L10-L20, or null' }
              }
            }
          }
        }
      }
    }
  }
});

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Cuts a string to `max` UTF-16 units without splitting a surrogate pair. */
export function cut(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Multi-line text: control characters other than tab and newline removed. */
export function cleanText(value, max) {
  const text = String(value).replace(/\r\n?/g, '\n').replace(CONTROL, '');
  return { text: cut(text, max), cut: text.length > max };
}

/** Single-line text: every control character becomes a space. */
export function cleanLine(value, max) {
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return { text: cut(text, max), cut: text.length > max };
}

const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Returns a function that removes machine-specific absolute paths and other
 * secrets from free text: the project roots become relative, the home
 * directory becomes "~", and every literal in `secrets` is replaced.
 */
export function redactor({ roots = [], home = null, secrets = [] } = {}) {
  const rules = [];
  for (const root of [...new Set(roots.filter(r => typeof r === 'string' && r.length > 1))].sort((a, b) => b.length - a.length)) {
    rules.push([new RegExp(`${escapeRegExp(root)}/`, 'g'), '']);
    rules.push([new RegExp(`${escapeRegExp(root)}(?![\\w-]|\\.\\w)`, 'g'), '[project root]']);
  }
  for (const secret of secrets.filter(s => typeof s === 'string' && s.length > 3)) rules.push([new RegExp(escapeRegExp(secret), 'g'), '[redacted]']);
  if (typeof home === 'string' && home.length > 1) rules.push([new RegExp(`${escapeRegExp(home)}(?![\\w-]|\\.\\w)`, 'g'), '~']);
  // Any other user home directory or macOS temporary folder.
  rules.push([/\/(?:Users|home)\/[^/\s'"`)]+/g, '~']);
  rules.push([/\/(?:private\/)?var\/folders\/[^\s'"`)]+/g, '[temp]']);
  // Generic credentials, private keys and UUIDs (shared/redact.mjs).
  return text => redactSecrets(rules.reduce((s, [re, to]) => s.replace(re, to), text));
}

const LINES = /^L\d{1,6}(-L?\d{1,6})?$/;

/** Normalizes a line reference to "L10" or "L10-L20"; null when not recognisable. */
export function normalizeLines(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 1e6) return `L${value}`;
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/^lines?\s*/i, '');
  if (LINES.test(s)) return s;
  const m = /^L?(\d{1,6})(?:\s*[-–:]\s*L?(\d{1,6}))?$/i.exec(s);
  if (!m) return null;
  return m[2] ? `L${m[1]}-L${m[2]}` : `L${m[1]}`;
}

/**
 * Normalizes an evidence path to a path relative to one of `roots`; null
 * when it cannot be expressed as one (absolute elsewhere, escapes with "..").
 */
export function relativeEvidencePath(file, roots) {
  if (typeof file !== 'string') return null;
  let p = file.trim().replace(/^file:\/\//, '');
  if (p.length === 0 || p.length > 1000 || /[\u0000-\u001f]/.test(p)) return null;
  if (p.startsWith('/')) {
    const root = roots.find(r => p === r || p.startsWith(r + '/'));
    if (!root) return null;
    p = p.slice(root.length + 1);
  }
  const normalized = posix.normalize(p);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return null;
  const clean = normalized.replace(/^\.\//, '').replace(/\/$/, '');
  return RelativePath.safeParse(clean).success ? clean : null;
}

/**
 * Validates and bounds raw provider output. Returns
 * `{ ok: true, result }` (evidence not yet verified) or `{ ok: false }` when
 * the output does not have the result shape at all.
 */
export function normalizeResult(raw, { redact = s => s } = {}) {
  if (!isObject(raw) || typeof raw.summary !== 'string') return { ok: false };
  if (raw.findings !== undefined && !Array.isArray(raw.findings)) return { ok: false };
  let truncated = false;
  const status = RESULT_STATUSES.includes(raw.status) ? raw.status : 'partial';
  const summary = cleanText(redact(raw.summary), LIMITS.summaryMax);
  truncated ||= summary.cut;
  const rawFindings = raw.findings ?? [];
  if (rawFindings.length > LIMITS.findingsMax) truncated = true;
  const findings = [];
  for (const f of rawFindings.slice(0, LIMITS.findingsMax)) {
    if (!isObject(f) || typeof f.title !== 'string') { truncated = true; continue; }
    const title = cleanLine(redact(f.title), 200);
    const detail = cleanText(redact(typeof f.detail === 'string' ? f.detail : ''), LIMITS.findingDetailMax);
    truncated ||= title.cut || detail.cut;
    const evidenceIn = Array.isArray(f.evidence) ? f.evidence : [];
    if (evidenceIn.length > LIMITS.evidenceMax) truncated = true;
    const evidence = [];
    for (const e of evidenceIn.slice(0, LIMITS.evidenceMax)) {
      const item = typeof e === 'string' ? { file: e, lines: null } : e;
      if (!isObject(item) || typeof item.file !== 'string') { truncated = true; continue; }
      let file = item.file;
      let lines = normalizeLines(item.lines);
      // "src/a.js:12-20" carries its line range in the path.
      const suffix = /^(.*?):(\d{1,6}(?:-\d{1,6})?)$/.exec(file);
      if (suffix) { file = suffix[1]; lines ??= normalizeLines(suffix[2]); }
      evidence.push({ file, lines });
    }
    findings.push({
      title: title.text.length > 0 ? title.text : t('tasks.result.untitledFinding'),
      detail: detail.text,
      severity: SEVERITIES.includes(f.severity) ? f.severity : 'info',
      evidence
    });
  }
  return { ok: true, result: { status, summary: summary.text, findings, truncated } };
}

/**
 * Resolves and verifies every evidence path against the project root the
 * task ran in. `roots` are the absolute spellings of that root (canonical
 * first) used to relativize absolute paths. Paths that cannot be expressed
 * relative to the root are dropped (and `truncated` set); the rest are
 * `verified` only when a regular file exists there inside the root.
 */
export async function verifyEvidence(result, { root, roots = [root], presence = artifactPresence } = {}) {
  let truncated = result.truncated;
  const findings = [];
  for (const f of result.findings) {
    const evidence = [];
    for (const e of f.evidence) {
      const file = relativeEvidencePath(e.file, roots);
      if (file === null) { truncated = true; continue; }
      let verified = false;
      try { verified = root ? (await presence(root, file)) === true : false; } catch { verified = false; }
      evidence.push({ file, lines: e.lines, verified });
    }
    findings.push({ ...f, evidence });
  }
  const out = { status: result.status, summary: result.summary, findings, truncated };
  return TaskResult.parse(out);
}
