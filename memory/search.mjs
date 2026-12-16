// Tokenized, ranked search over memory records. Shared by the memory store
// (workspace_memory queries) and context assembly (relevance to a purpose).
//
// Ranking: every distinct query token scores once per field, with field
// weights title 9 > tags 4 > body 2 (a prefix match of at least three
// characters scores half). A record that matches a token only in its title
// therefore always outranks one that matches it only in its tags, which in
// turn outranks one that matches it only in its body. Ties are broken by the
// most recent update.
const WEIGHTS = Object.freeze({ title: 9, tags: 4, body: 2 });
const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'of', 'to', 'in', 'on', 'an', 'is', 'are', 'be', 'this', 'that', 'it', 'as', 'at', 'by', 'or', 'from']);
const MAX_QUERY_TOKENS = 24;

/** Lowercase word tokens without diacritics; tokens of one character and stopwords are dropped. */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length >= 2 && !STOPWORDS.has(token));
}

/** Distinct query tokens, bounded. */
export function queryTokens(query) {
  return [...new Set(tokenize(query))].slice(0, MAX_QUERY_TOKENS);
}

function fieldScore(tokens, q, weight) {
  if (tokens.has(q)) return weight;
  if (q.length >= 3) for (const token of tokens) if (token.startsWith(q)) return weight / 2;
  return 0;
}

/** Precomputes the token sets of a record (title, tags, body). */
export function indexRecord(record) {
  return {
    title: new Set(tokenize(record.title)),
    tags: new Set(record.tags.flatMap(tag => [tag, ...tokenize(tag)])),
    body: new Set(tokenize(record.body))
  };
}

/** Relevance of one record to the query tokens; 0 means no match. */
export function score(index, tokens) {
  let total = 0;
  for (const q of tokens) {
    total += fieldScore(index.title, q, WEIGHTS.title) + fieldScore(index.tags, q, WEIGHTS.tags) + fieldScore(index.body, q, WEIGHTS.body);
  }
  return total;
}

const newestFirst = (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Ranks records against a query. Without query tokens every record is kept,
 * newest first; with tokens only matching records are kept, best first.
 * Returns [{ record, score }].
 */
export function rank(records, query) {
  const tokens = queryTokens(query ?? '');
  if (tokens.length === 0) return [...records].sort(newestFirst).map(record => ({ record, score: 0 }));
  return records
    .map(record => ({ record, score: score(indexRecord(record), tokens) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || newestFirst(a.record, b.record));
}

export { newestFirst };
