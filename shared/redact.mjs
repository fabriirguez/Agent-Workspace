// Best-effort redaction of sensitive values in text that leaves the workspace
// towards the model or a file: provider results, graph labels, vault notes,
// memory proposals, context packages, handoffs and exports. Pure, browser-safe.
//
// It removes well-known credential formats, key/value secrets, private key
// blocks, bearer tokens, UUIDs (session ids) and user home paths. It cannot
// recognise every secret; it is a safety net, not a guarantee (docs/SECURITY.md).

const SECRET_PATTERNS = [
  // Private key blocks.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted private key]'],
  // Well-known token formats.
  [/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,})\b/g, '[redacted]'],
  // Authorization headers.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g, '$1 [redacted]'],
  // key = value / key: value secrets.
  [/\b((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|private[_-]?key|access[_-]?key|client[_-]?secret|auth)(?:[_-][A-Za-z0-9]+)*)(["']?\s*[:=]\s*)(["']?)[^\s"'`,;]{6,}\3/gi, '$1$2$3[redacted]$3'],
  // Credentials in URLs.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@'],
  // UUIDs (session and agent ids).
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]']
];

const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes credentials, secrets, private keys and UUIDs. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  return SECRET_PATTERNS.reduce((s, [re, to]) => s.replace(re, to), text);
}

/**
 * Replaces project roots (with "."), the home directory and any other user
 * home folder (with "~") and macOS temporary folders.
 */
export function redactPaths(text, { home = null, roots = [] } = {}) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let s = text;
  for (const root of [...new Set(roots.filter(r => typeof r === 'string' && r.length > 1))].sort((a, b) => b.length - a.length)) {
    s = s.replace(new RegExp(`${escapeRegExp(root)}(?=/|\\b|$)`, 'g'), '.');
  }
  if (typeof home === 'string' && home.length > 1) s = s.replace(new RegExp(`${escapeRegExp(home)}(?=/|\\b|$)`, 'g'), '~');
  s = s.replace(/\/(?:Users|home)\/[^/\s'"`)\]]+/g, '~');
  s = s.replace(/\/(?:private\/)?var\/folders\/[^\s'"`)\]]+/g, '[temp]');
  return s;
}

/** Both. */
export function redactSensitive(text, options = {}) {
  return redactPaths(redactSecrets(text), options);
}
