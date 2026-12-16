// Graphify knowledge graphs (v1.0): safe, bounded loading of
// <primary root>/graphify-out/graph.json (NetworkX node-link JSON) and
// in-memory queries.
//
// The graph is untrusted project data. It is read with a size bound, without
// following symbolic links, normalized to the contract's GraphNode/GraphEdge
// (unknown fields dropped, identifiers and labels bounded, source files made
// relative or dropped) and never used to locate other files, except the
// source files listed in manifest.json, which are only stat'ed, inside the
// project root, to decide whether the graph is stale.
import { lstat, realpath } from 'node:fs/promises';
import { redactPaths, redactSensitive } from '../shared/redact.mjs';
import { join, dirname } from 'node:path';
import { LIMITS } from '../shared/knowledge-contract.mjs';
import { cleanLine, cleanText, decodeText, isInside, readRegularFile, safeRelative, TooLargeError, UnsafeFileError } from './fs.mjs';

export const GRAPH_DIR = 'graphify-out';
export const GRAPH_FILE = 'graph.json';
export const REPORT_FILE = 'GRAPH_REPORT.md';
export const MANIFEST_FILE = 'manifest.json';
export const STALE_HOURS = 24 * 7;
export const MANIFEST_SOURCES_MAX = 2000;
export const MANIFEST_BYTES_MAX = 16 * 1024 * 1024;
export const REPORT_CHARS_MAX = 16 * 1024;
export const GRAPH_NODES_HARD_MAX = 500_000;
export const GRAPH_EDGES_HARD_MAX = 2_000_000;
const HUBS_MAX = 20;
const COMMUNITIES_MAX = 50;
const KINDS_MAX = 50;
const RELATIONS_MAX = 100;
const FRESHNESS_TTL_MS = 60_000;
const ID_MAX = 300;

const TOKEN = /^[a-z][a-z0-9_-]{0,47}$/;
const RELATION = /^[A-Za-z0-9_.:-]{1,64}$/;
const CONFIDENCE = /^[A-Za-z_]{1,32}$/;

const idOf = v => {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string' || v.length === 0 || v.length > ID_MAX || /[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
};

function relationOf(v) {
  if (typeof v !== 'string') return 'related';
  if (RELATION.test(v)) return v;
  const s = v.replace(/[^A-Za-z0-9_.:-]+/g, '_').slice(0, 64);
  return s.length > 0 ? s : 'related';
}

/**
 * Normalizes parsed node-link JSON. Returns the in-memory graph or throws
 * 'invalid' / 'too-large' state errors.
 */
export function normalizeGraph(raw, root = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.nodes)) throw stateError('invalid');
  const rawLinks = Array.isArray(raw.links) ? raw.links : Array.isArray(raw.edges) ? raw.edges : [];
  if (raw.nodes.length > GRAPH_NODES_HARD_MAX || rawLinks.length > GRAPH_EDGES_HARD_MAX) throw stateError('too-large');
  const nodes = [];
  const index = new Map();      // displayed (redacted) id -> node index
  const rawIndex = new Map();   // id as written in the file -> node index (for links)
  const shown = s => redactSensitive(s, { roots: root ? [root] : [] });
  for (const n of raw.nodes) {
    if (!n || typeof n !== 'object') continue;
    const rawId = idOf(n.id);
    if (rawId === null || rawIndex.has(rawId)) continue;
    // Ids only lose home and root paths (never UUIDs or other content), and
    // stay unique: two raw ids that become equal keep a numeric suffix, so no
    // node or edge is merged away (follow-up review regression).
    let id = redactPaths(rawId, { roots: root ? [root] : [] }).slice(0, 290);
    for (let n = 2; index.has(id); n++) id = `${redactPaths(rawId, { roots: root ? [root] : [] }).slice(0, 280)}#${n}`;
    const kind = typeof n.file_type === 'string' && TOKEN.test(n.file_type.toLowerCase()) ? n.file_type.toLowerCase() : null;
    let location = null;
    if (typeof n.source_location === 'string') location = cleanLine(n.source_location, 40) || null;
    else if (Number.isInteger(n.source_location) && n.source_location >= 0) location = `L${n.source_location}`.slice(0, 40);
    const community = Number.isInteger(n.community) && n.community >= 0 && n.community <= 1_000_000 ? n.community : null;
    rawIndex.set(rawId, nodes.length);
    index.set(id, nodes.length);
    nodes.push({
      id,
      label: shown((typeof n.label === 'string' ? cleanLine(n.label, 300) : '') || cleanLine(id, 300) || 'node').slice(0, 300),
      kind,
      file: safeRelative(n.source_file, root),
      location,
      community,
      communityName: community !== null && typeof n.community_name === 'string' ? shown(cleanLine(n.community_name, 120)).slice(0, 120) || null : null,
      degree: 0
    });
  }
  const edges = [];
  const out = nodes.map(() => []);
  const inc = nodes.map(() => []);
  for (const l of rawLinks) {
    if (!l || typeof l !== 'object') continue;
    const s = rawIndex.get(idOf(l.source));
    const t = rawIndex.get(idOf(l.target));
    if (s === undefined || t === undefined) continue;
    const e = edges.length;
    edges.push({ s, t, relation: relationOf(l.relation), confidence: typeof l.confidence === 'string' && CONFIDENCE.test(l.confidence) ? l.confidence : null });
    out[s].push(e);
    inc[t].push(e);
    nodes[s].degree += 1;
    nodes[t].degree += 1;
  }
  const communities = new Map();
  for (const n of nodes) {
    if (n.community === null) continue;
    const c = communities.get(n.community) ?? { id: n.community, label: null, size: 0 };
    c.size += 1;
    if (c.label === null && n.communityName) c.label = n.communityName;
    communities.set(n.community, c);
  }
  const kinds = new Map();
  for (const n of nodes) { const k = (n.kind ?? 'unknown').slice(0, 40); kinds.set(k, (kinds.get(k) ?? 0) + 1); }
  const relations = new Map();
  for (const e of edges) relations.set(e.relation, (relations.get(e.relation) ?? 0) + 1);
  return { directed: raw.directed === true, nodes, index, edges, out, inc, communities, kinds, relations };
}

function stateError(state) {
  const e = new Error(state);
  e.state = state;
  return e;
}

/** Output shape of a node (contract GraphNode). */
export const nodeOut = n => ({ id: n.id, label: n.label, kind: n.kind, file: n.file, location: n.location, community: n.community, degree: n.degree });

const edgeOut = (g, e) => ({ source: g.nodes[e.s].id, target: g.nodes[e.t].id, relation: e.relation, confidence: e.confidence });

const byDegree = g => (a, b) => g.nodes[b].degree - g.nodes[a].degree || (g.nodes[a].id < g.nodes[b].id ? -1 : 1);

const topEntries = (map, max) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max));

/**
 * Where the graph of a project root lives. `graphify-out` must be a real
 * directory (a symbolic link is refused). kind: 'ok' | 'missing' | 'unsafe'.
 */
export async function locateGraph(root) {
  if (!root) return { kind: 'missing', dir: null, file: null };
  const dir = join(root, GRAPH_DIR);
  try {
    const info = await lstat(dir);
    if (!info.isDirectory()) return { kind: 'unsafe', dir, file: null };
  } catch (e) {
    return { kind: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'missing' : 'unsafe', dir, file: null };
  }
  return { kind: 'ok', dir, file: join(dir, GRAPH_FILE) };
}

/** True when graph.json exists below a real graphify-out as a regular file (not a link). */
export async function graphFilePresent(root) {
  const where = await locateGraph(root);
  if (where.kind !== 'ok') return false;
  try { return (await lstat(where.file)).isFile(); } catch { return false; }
}

/**
 * Graph store with a small cache keyed by file identity, size and
 * modification time, so every call sees a rebuilt graph without a restart.
 */
export function createGraphStore({ bytesMax = LIMITS.graphBytesMax, cacheSize = 4, now = () => Date.now() } = {}) {
  const cache = new Map(); // file -> { stamp, promise }
  const freshnessCache = new Map(); // file -> { stamp, at, stale }

  async function load(root) {
    const where = await locateGraph(root);
    if (where.kind === 'missing') return { state: 'missing' };
    if (where.kind === 'unsafe') return { state: 'invalid' };
    let info;
    try {
      info = await lstat(where.file);
    } catch (e) {
      return { state: e.code === 'ENOENT' ? 'missing' : 'invalid' };
    }
    if (!info.isFile()) return { state: 'invalid' };
    if (info.size > bytesMax) return { state: 'too-large', mtimeMs: info.mtimeMs };
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
    const hit = cache.get(where.file);
    if (hit && hit.stamp === stamp) {
      cache.delete(where.file);
      cache.set(where.file, hit);
      return hit.promise;
    }
    const promise = read(where.file, root, stamp);
    cache.set(where.file, { stamp, promise });
    while (cache.size > cacheSize) cache.delete(cache.keys().next().value);
    const result = await promise;
    // Failed reads are not cached: the next call retries.
    if (result.state !== 'available' && cache.get(where.file)?.promise === promise) cache.delete(where.file);
    return result;
  }

  async function read(file, root, stamp) {
    let data;
    try {
      data = await readRegularFile(file, bytesMax);
    } catch (e) {
      if (e instanceof TooLargeError) return { state: 'too-large' };
      if (e instanceof UnsafeFileError) return { state: 'invalid' };
      return { state: e.code === 'ENOENT' ? 'missing' : 'invalid' };
    }
    let raw;
    try { raw = JSON.parse(decodeText(data.buffer)); } catch { return { state: 'invalid', mtimeMs: data.mtimeMs }; }
    try {
      const graph = normalizeGraph(raw, root);
      return { state: 'available', graph, mtimeMs: data.mtimeMs, file, stamp };
    } catch (e) {
      return { state: e.state ?? 'invalid', mtimeMs: data.mtimeMs };
    }
  }

  /** Freshness of a loaded graph: { builtAt, ageHours, stale }. */
  async function freshness(root, loaded) {
    if (!Number.isFinite(loaded?.mtimeMs)) return { builtAt: null, ageHours: null, stale: false };
    const ageHours = Math.max(0, Math.round(((now() - loaded.mtimeMs) / 3_600_000) * 100) / 100);
    const base = { builtAt: new Date(loaded.mtimeMs).toISOString(), ageHours };
    if (ageHours > STALE_HOURS) return { ...base, stale: true };
    const key = join(root, GRAPH_DIR);
    const stamp = `${loaded.stamp ?? loaded.mtimeMs}`;
    const hit = freshnessCache.get(key);
    if (hit && hit.stamp === stamp && now() - hit.at < FRESHNESS_TTL_MS) return { ...base, stale: hit.stale };
    const stale = await sourcesChanged(root);
    freshnessCache.set(key, { stamp, at: now(), stale });
    return { ...base, stale };
  }

  return { load, freshness, clear: () => { cache.clear(); freshnessCache.clear(); } };
}

/**
 * True when a source listed in graphify-out/manifest.json was modified after
 * Graphify last saw it, or no longer exists. At most MANIFEST_SOURCES_MAX
 * sources are checked, by lstat only, and only paths that stay inside the
 * project root (no "..", no absolute paths outside it, no directory that
 * resolves elsewhere). An absent or unreadable manifest means "unknown":
 * false.
 */
export async function sourcesChanged(root) {
  let manifest;
  try {
    const data = await readRegularFile(join(root, GRAPH_DIR, MANIFEST_FILE), MANIFEST_BYTES_MAX);
    manifest = JSON.parse(decodeText(data.buffer));
  } catch {
    return false;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  const dirs = new Map(); // relative dir -> inside root?
  const dirInside = async rel => {
    if (!dirs.has(rel)) {
      dirs.set(rel, (async () => {
        try { return isInside(root, await realpath(join(root, rel))); } catch (e) { return e.code === 'ENOENT' ? 'gone' : false; }
      })());
    }
    return dirs.get(rel);
  };
  const entries = [];
  for (const key of Object.keys(manifest)) {
    if (entries.length >= MANIFEST_SOURCES_MAX) break;
    const rel = safeRelative(key, root);
    const entry = manifest[key];
    if (!rel || !entry || typeof entry !== 'object') continue;
    const seen = Number.isFinite(entry.seen) ? entry.seen : Number.isFinite(entry.mtime) ? entry.mtime : null;
    if (seen === null) continue;
    entries.push([rel, seen]);
  }
  const check = async ([rel, seen]) => {
    const inside = await dirInside(dirname(rel));
    if (inside === 'gone') return true;
    if (inside !== true) return false;
    try {
      const info = await lstat(join(root, rel));
      if (!info.isFile()) return false;
      return info.mtimeMs / 1000 > seen + 0.001;
    } catch (e) {
      return e.code === 'ENOENT';
    }
  };
  for (let i = 0; i < entries.length; i += 64) {
    const results = await Promise.all(entries.slice(i, i + 64).map(check));
    if (results.some(Boolean)) return true;
  }
  return false;
}

/**
 * Bounded GRAPH_REPORT.md excerpt with the project root and home directory
 * replaced by placeholders, so no absolute path leaves the server. Null when
 * absent or unreadable.
 */
export async function reportExcerpt(root, home = null) {
  try {
    const data = await readRegularFile(join(root, GRAPH_DIR, REPORT_FILE), REPORT_CHARS_MAX * 4, { truncate: true });
    let text = decodeText(data.buffer, data.truncated);
    text = text.split(root).join('.');
    if (home) text = text.split(home).join('~');
    text = cleanText(text, REPORT_CHARS_MAX);
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

// ---- Queries --------------------------------------------------------------

export class GraphQueryError extends Error {
  constructor(code) {
    super(code);
    this.name = 'GraphQueryError';
    this.code = code; // 'queryRequired' | 'nodeRequired' | 'nodeNotFound' | 'targetRequired' | 'targetNotFound' | 'communityNotFound'
  }
}

/** Index of a node given by id, or by exact (case-insensitive) label. */
export function resolveNode(g, ref) {
  if (typeof ref !== 'string' || ref.length === 0) return null;
  const byId = g.index.get(ref);
  if (byId !== undefined) return byId;
  const want = ref.trim().toLowerCase();
  const cmp = byDegree(g);
  let best = null;
  for (let i = 0; i < g.nodes.length; i++) {
    if (g.nodes[i].label.toLowerCase() !== want) continue;
    if (best === null || cmp(i, best) < 0) best = i;
  }
  return best;
}

function neighbors(g, v, mode) {
  const out = [];
  if (mode !== 'in') for (const e of g.out[v]) out.push(g.edges[e].t);
  if (mode !== 'out') for (const e of g.inc[v]) out.push(g.edges[e].s);
  return [...new Set(out)].sort(byDegree(g));
}

/** Breadth-first traversal up to `depth` levels and `limit` nodes. */
export function traverse(g, start, depth, limit, mode) {
  const seen = new Set([start]);
  const order = [start];
  let frontier = [start];
  let truncated = false;
  for (let d = 1; d <= depth && frontier.length > 0 && !truncated; d++) {
    const next = [];
    for (const v of frontier) {
      for (const w of neighbors(g, v, mode)) {
        if (seen.has(w)) continue;
        if (order.length >= limit) { truncated = true; break; }
        seen.add(w);
        order.push(w);
        next.push(w);
      }
      if (truncated) break;
    }
    frontier = next;
  }
  return { order, truncated };
}

/**
 * Edges whose two endpoints are in `set`, bounded by `max`. A first pass
 * gives every node one edge to another node of the set when it has one, so a
 * bounded view never draws a connected node as isolated; the other edges
 * follow in node order until `max`.
 */
function edgesAmong(g, order, set, max = LIMITS.edgesMax) {
  const picked = new Set();
  const covered = new Set();
  let truncated = false;
  for (const v of order) {
    if (covered.has(v)) continue;
    const e = g.out[v].find(x => g.edges[x].t !== v && set.has(g.edges[x].t))
      ?? g.inc[v].find(x => g.edges[x].s !== v && set.has(g.edges[x].s));
    if (e === undefined) continue;
    if (picked.size >= max) { truncated = true; break; }
    picked.add(e);
    covered.add(g.edges[e].s);
    covered.add(g.edges[e].t);
  }
  for (const v of order) {
    if (truncated) break;
    for (const e of g.out[v]) {
      if (picked.has(e) || !set.has(g.edges[e].t)) continue;
      if (picked.size >= max) { truncated = true; break; }
      picked.add(e);
    }
  }
  return { edges: [...picked].map(e => edgeOut(g, g.edges[e])), truncated };
}

/** Shortest path (at most LIMITS.pathMax nodes); null when none within the bound. */
export function shortestPath(g, from, to) {
  if (from === to) return { nodes: [from], edges: [] };
  const mode = g.directed ? 'out' : 'both';
  const parent = new Map([[from, null]]);
  let frontier = [from];
  for (let hops = 1; hops < LIMITS.pathMax && frontier.length > 0; hops++) {
    const next = [];
    for (const v of frontier) {
      const steps = [];
      for (const e of g.out[v]) steps.push([g.edges[e].t, e]);
      if (mode === 'both') for (const e of g.inc[v]) steps.push([g.edges[e].s, e]);
      for (const [w, e] of steps) {
        if (parent.has(w)) continue;
        parent.set(w, [v, e]);
        if (w === to) {
          const nodes = [to];
          const edges = [];
          let cur = to;
          while (parent.get(cur) !== null) {
            const [p, pe] = parent.get(cur);
            edges.unshift(pe);
            nodes.unshift(p);
            cur = p;
          }
          return { nodes, edges };
        }
        next.push(w);
      }
    }
    frontier = next;
  }
  return null;
}

function search(g, query, limit) {
  const q = query.trim().toLowerCase();
  if (q.length === 0) throw new GraphQueryError('queryRequired');
  const scored = [];
  for (let i = 0; i < g.nodes.length; i++) {
    const n = g.nodes[i];
    const label = n.label.toLowerCase();
    let score = 0;
    if (label === q) score = 100;
    else if (label.startsWith(q)) score = 80;
    else if (label.includes(q)) score = 60;
    else if (n.id.toLowerCase().includes(q)) score = 40;
    else if (n.file && n.file.toLowerCase().includes(q)) score = 20;
    if (score > 0) scored.push([score, i]);
  }
  const cmp = byDegree(g);
  scored.sort((a, b) => b[0] - a[0] || cmp(a[1], b[1]));
  return { order: scored.slice(0, limit).map(([, i]) => i), truncated: scored.length > limit };
}

function communityOf(g, query) {
  if (typeof query !== 'string' || query.trim().length === 0) throw new GraphQueryError('queryRequired');
  const q = query.trim();
  if (/^\d{1,7}$/.test(q) && g.communities.has(Number(q))) return Number(q);
  const want = q.toLowerCase();
  for (const c of [...g.communities.values()].sort((a, b) => b.size - a.size || a.id - b.id)) {
    if (c.label && c.label.toLowerCase() === want) return c.id;
  }
  throw new GraphQueryError('communityNotFound');
}

/** Summary view without the report (added by the caller). */
export function summarize(g) {
  const hubs = g.nodes.map((_, i) => i).sort(byDegree(g)).slice(0, HUBS_MAX).map(i => nodeOut(g.nodes[i]));
  const communities = [...g.communities.values()]
    .sort((a, b) => b.size - a.size || a.id - b.id)
    .slice(0, COMMUNITIES_MAX)
    .map(c => ({ id: c.id, label: c.label, size: c.size }));
  return { hubs, communities, kinds: topEntries(g.kinds, KINDS_MAX), relations: topEntries(g.relations, RELATIONS_MAX), report: null };
}

/**
 * Runs one view. Returns { summary, nodes, edges, path, truncated }; throws
 * GraphQueryError for missing or unknown references.
 */
export function queryGraph(g, { view = 'summary', query, node, target, depth = 1, limit = 50 } = {}) {
  limit = Math.min(Math.max(1, limit), LIMITS.nodesMax);
  depth = Math.min(Math.max(1, depth), LIMITS.depthMax);
  const empty = { summary: null, nodes: [], edges: [], path: null, truncated: false };
  const source = () => {
    const ref = node ?? query;
    if (ref === undefined) throw new GraphQueryError('nodeRequired');
    const i = resolveNode(g, ref);
    if (i === null) throw new GraphQueryError('nodeNotFound');
    return i;
  };
  switch (view) {
    case 'summary':
      return { ...empty, summary: summarize(g) };
    case 'hubs': {
      const ranked = g.nodes.map((_, i) => i).sort(byDegree(g));
      const order = ranked.slice(0, limit);
      const edges = edgesAmong(g, order, new Set(order));
      return { ...empty, nodes: order.map(i => nodeOut(g.nodes[i])), edges: edges.edges, truncated: ranked.length > limit || edges.truncated };
    }
    case 'search': {
      if (query === undefined) throw new GraphQueryError('queryRequired');
      const { order, truncated } = search(g, query, limit);
      const edges = edgesAmong(g, order, new Set(order));
      return { ...empty, nodes: order.map(i => nodeOut(g.nodes[i])), edges: edges.edges, truncated: truncated || edges.truncated };
    }
    case 'node':
    case 'dependencies':
    case 'dependents': {
      const start = source();
      const mode = view === 'node' ? 'both' : view === 'dependencies' ? 'out' : 'in';
      const { order, truncated } = traverse(g, start, depth, limit, mode);
      const set = new Set(order);
      const edges = edgesAmong(g, order, set);
      return { ...empty, nodes: order.map(i => nodeOut(g.nodes[i])), edges: edges.edges, truncated: truncated || edges.truncated };
    }
    case 'path': {
      const from = source();
      if (target === undefined) throw new GraphQueryError('targetRequired');
      const to = resolveNode(g, target);
      if (to === null) throw new GraphQueryError('targetNotFound');
      const found = shortestPath(g, from, to);
      if (!found) return { ...empty, nodes: [nodeOut(g.nodes[from]), ...(from === to ? [] : [nodeOut(g.nodes[to])])] };
      return {
        ...empty,
        nodes: found.nodes.map(i => nodeOut(g.nodes[i])),
        edges: found.edges.map(e => edgeOut(g, g.edges[e])),
        path: found.nodes.map(i => g.nodes[i].id)
      };
    }
    case 'community': {
      const id = communityOf(g, query);
      const members = [];
      for (let i = 0; i < g.nodes.length; i++) if (g.nodes[i].community === id) members.push(i);
      members.sort(byDegree(g));
      const order = members.slice(0, limit);
      const edges = edgesAmong(g, order, new Set(order));
      return { ...empty, nodes: order.map(i => nodeOut(g.nodes[i])), edges: edges.edges, truncated: members.length > limit || edges.truncated };
    }
    default:
      return empty;
  }
}
