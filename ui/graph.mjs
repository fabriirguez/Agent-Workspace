// Interactive SVG view of a bounded knowledge subgraph (at most 200 nodes and
// 400 edges, the contract limits). No graph library: a deterministic
// force-directed layout (Fruchterman–Reingold with cooling) is computed in JS,
// so the same subgraph always gets the same picture. The view supports pan
// (drag or arrow keys), zoom (wheel, buttons or +/-) and click-to-focus;
// keyboard users select nodes through the node list the caller renders next
// to it. Labels are data and are set only through textContent.
import { s } from './dom.mjs';

export const GRAPH_MAX_NODES = 200;
export const GRAPH_MAX_EDGES = 400;
export const VIEW_W = 640;
export const VIEW_H = 400;
const MARGIN = 24;
const LABEL_LIMIT = 60;     // above this many nodes only focus and path nodes are labelled
const ZOOM_MIN = 0.3;
const ZOOM_MAX = 6;

/** Keeps at most the contract limits and only edges between kept nodes. */
export function boundGraph(nodes, edges) {
  const kept = [];
  const ids = new Set();
  for (const n of nodes) {
    if (kept.length >= GRAPH_MAX_NODES) break;
    if (ids.has(n.id)) continue;
    ids.add(n.id);
    kept.push(n);
  }
  const keptEdges = [];
  for (const e of edges) {
    if (keptEdges.length >= GRAPH_MAX_EDGES) break;
    if (e.source !== e.target && ids.has(e.source) && ids.has(e.target)) keptEdges.push(e);
  }
  return { nodes: kept, edges: keptEdges };
}

// FNV-1a: stable pseudo-random seed per node id.
function hash(text) {
  let x = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { x ^= text.charCodeAt(i); x = Math.imul(x, 0x01000193); }
  return x >>> 0;
}

/**
 * Deterministic layout. Returns Map(id -> { x, y }) inside the view box.
 * `pinned` (optional) is placed at the center and does not move.
 */
export function layoutGraph(nodes, edges, { width = VIEW_W, height = VIEW_H, pinned = null } = {}) {
  const n = nodes.length;
  const pos = new Map();
  if (!n) return pos;
  const cx = width / 2;
  const cy = height / 2;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  nodes.forEach((node, i) => {
    const seed = hash(node.id);
    const angle = (seed % 3600) / 3600 * Math.PI * 2;
    const radius = (0.25 + 0.75 * ((seed >>> 12) % 1000) / 1000) * Math.min(width, height) / 2.2;
    xs[i] = cx + Math.cos(angle) * radius;
    ys[i] = cy + Math.sin(angle) * radius;
  });
  const pin = pinned !== null && index.has(pinned) ? index.get(pinned) : -1;
  if (pin >= 0) { xs[pin] = cx; ys[pin] = cy; }
  if (n === 1) { pos.set(nodes[0].id, { x: cx, y: cy }); return pos; }

  const links = edges.map(e => [index.get(e.source), index.get(e.target)]).filter(([a, b]) => a !== undefined && b !== undefined && a !== b);
  const k = Math.sqrt((width - 2 * MARGIN) * (height - 2 * MARGIN) / n) * 0.75;
  const k2 = k * k;
  const iterations = n <= 50 ? 260 : n <= 120 ? 180 : 120;
  let temperature = width / 8;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  for (let it = 0; it < iterations; it++) {
    dx.fill(0);
    dy.fill(0);
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) {
        let ddx = xs[a] - xs[b];
        let ddy = ys[a] - ys[b];
        let d2 = ddx * ddx + ddy * ddy;
        if (d2 < 0.01) { ddx = ((a * 7 + b) % 5) - 2 || 1; ddy = ((a + b * 3) % 5) - 2 || 1; d2 = ddx * ddx + ddy * ddy; }
        const f = k2 / d2;
        dx[a] += ddx * f; dy[a] += ddy * f;
        dx[b] -= ddx * f; dy[b] -= ddy * f;
      }
    }
    for (const [a, b] of links) {
      const ddx = xs[a] - xs[b];
      const ddy = ys[a] - ys[b];
      const d = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
      const f = d / k;
      dx[a] -= ddx * f; dy[a] -= ddy * f;
      dx[b] += ddx * f; dy[b] += ddy * f;
    }
    for (let a = 0; a < n; a++) {
      if (a === pin) continue;
      // Gentle gravity keeps disconnected parts on screen.
      dx[a] += (cx - xs[a]) * 0.02 * k / 10;
      dy[a] += (cy - ys[a]) * 0.02 * k / 10;
      const len = Math.sqrt(dx[a] * dx[a] + dy[a] * dy[a]);
      if (len > 0) {
        const step = Math.min(len, temperature);
        xs[a] += dx[a] / len * step;
        ys[a] += dy[a] / len * step;
      }
      xs[a] = Math.min(width - MARGIN, Math.max(MARGIN, xs[a]));
      ys[a] = Math.min(height - MARGIN, Math.max(MARGIN, ys[a]));
    }
    temperature = Math.max(0.5, temperature * 0.965);
  }
  nodes.forEach((node, i) => pos.set(node.id, { x: Math.round(xs[i] * 10) / 10, y: Math.round(ys[i] * 10) / 10 }));
  return pos;
}

const short = (label, max = 24) => (label.length > max ? `${label.slice(0, max - 1)}…` : label);

/**
 * Creates the graph view inside `container` (an element with an <svg> built
 * here). labels: { graph } accessible name (dictionary).
 * onSelect(id) is called when a node is clicked.
 */
export function createGraphView({ doc, on, container, labels, onSelect }) {
  let view = { k: 1, x: 0, y: 0 };
  let layoutKey = null;
  let positions = new Map();
  let drag = null;
  let viewport = null;
  let svg = null;

  const apply = () => { if (viewport) viewport.setAttribute('transform', `translate(${view.x.toFixed(1)} ${view.y.toFixed(1)}) scale(${view.k.toFixed(3)})`); };
  const zoomAt = (factor, px = VIEW_W / 2, py = VIEW_H / 2) => {
    const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, view.k * factor));
    view = { k, x: px - (px - view.x) * (k / view.k), y: py - (py - view.y) * (k / view.k) };
    apply();
  };
  const reset = () => { view = { k: 1, x: 0, y: 0 }; apply(); };

  /** Renders the subgraph; an unchanged node/edge set keeps its layout and the current pan/zoom. */
  function render({ nodes, edges, focus = null, path = [] }) {
    const g = boundGraph(nodes, edges);
    const key = JSON.stringify([g.nodes.map(x => x.id), g.edges.map(e => [e.source, e.target]), focus]);
    if (key !== layoutKey) {
      positions = layoutGraph(g.nodes, g.edges, { pinned: focus });
      layoutKey = key;
      view = { k: 1, x: 0, y: 0 };
    }
    const onPath = new Set(path);
    const pathEdges = new Set();
    for (let i = 1; i < path.length; i++) { pathEdges.add(`${path[i - 1]}\u0000${path[i]}`); pathEdges.add(`${path[i]}\u0000${path[i - 1]}`); }
    const showLabels = g.nodes.length <= LABEL_LIMIT;
    const radius = node => Math.min(12, 5 + Math.sqrt(node.degree || 0)) + (node.id === focus ? 3 : 0);
    // Labels form their own layer above all nodes, the focus label last, so
    // no node is drawn over a label.
    const labelled = g.nodes
      .filter(node => showLabels || node.id === focus || onPath.has(node.id))
      .sort((a, b) => (a.id === focus) - (b.id === focus));
    viewport = s(doc, 'g', { class: 'viewport' },
      s(doc, 'g', { class: 'edges' }, g.edges.map(e => {
        const a = positions.get(e.source);
        const b = positions.get(e.target);
        return s(doc, 'line', { class: pathEdges.has(`${e.source}\u0000${e.target}`) ? 'edge on-path' : 'edge', x1: a.x, y1: a.y, x2: b.x, y2: b.y, dataset: { relation: e.relation } });
      })),
      s(doc, 'g', { class: 'nodes' }, g.nodes.map(node => {
        const p = positions.get(node.id);
        const focused = node.id === focus;
        const r = Math.min(12, 5 + Math.sqrt(node.degree || 0));
        return s(doc, 'g', {
          class: `node${focused ? ' focus' : ''}${onPath.has(node.id) ? ' on-path' : ''}`,
          transform: `translate(${p.x} ${p.y})`,
          dataset: { id: node.id, c: node.community === null ? 'none' : node.community % 8 }
        },
        s(doc, 'circle', { r: focused ? r + 3 : r }),
        s(doc, 'title', { text: node.label }));
      })),
      s(doc, 'g', { class: 'labels', 'aria-hidden': 'true' }, labelled.map(node => {
        const p = positions.get(node.id);
        return s(doc, 'text', { class: node.id === focus ? 'focus' : null, x: p.x + radius(node) + 3, y: p.y + 4, dataset: { id: node.id }, text: short(node.label) });
      })));
    svg = s(doc, 'svg', {
      class: 'graph', viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, role: 'img', tabindex: '0', 'aria-label': labels.graph,
      dataset: { nodes: g.nodes.length, edges: g.edges.length }
    }, s(doc, 'rect', { class: 'graph-bg', x: 0, y: 0, width: VIEW_W, height: VIEW_H }), viewport);
    container.replaceChildren(svg);
    apply();
    return g;
  }

  // Pointer coordinates in view-box units.
  const toView = event => {
    const box = svg?.getBoundingClientRect?.();
    if (!box || !box.width) return { x: VIEW_W / 2, y: VIEW_H / 2 };
    return { x: (event.clientX - box.left) * VIEW_W / box.width, y: (event.clientY - box.top) * VIEW_H / box.height };
  };

  on(container, 'pointerdown', event => {
    if (!svg) return;
    drag = { start: toView(event), origin: { x: view.x, y: view.y }, moved: false };
  });
  on(container, 'pointermove', event => {
    if (!drag || drag.ended) return;
    const p = toView(event);
    const ddx = p.x - drag.start.x;
    const ddy = p.y - drag.start.y;
    if (Math.abs(ddx) + Math.abs(ddy) > 3) drag.moved = true;
    if (drag.moved) { view = { ...view, x: drag.origin.x + ddx, y: drag.origin.y + ddy }; apply(); }
  });
  // The click that ends a drag must not select a node: a moved drag is kept
  // (ended) until that click arrives or the next drag starts.
  const endDrag = () => { if (drag && !drag.moved) drag = null; else if (drag) drag.ended = true; };
  on(container, 'pointerup', endDrag);
  on(container, 'pointerleave', endDrag);
  on(container, 'click', event => {
    const node = event.target.closest?.('[data-id]');
    if (drag?.moved) { drag = null; return; }
    drag = null;
    if (node && container.contains(node)) onSelect(node.dataset.id);
  });
  on(container, 'wheel', event => {
    if (!svg) return;
    event.preventDefault();
    const p = toView(event);
    zoomAt(event.deltaY < 0 ? 1.15 : 1 / 1.15, p.x, p.y);
  });
  on(container, 'keydown', event => {
    if (event.target !== svg) return;
    const step = 40;
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[event.key]) { view = { ...view, x: view.x + moves[event.key][0], y: view.y + moves[event.key][1] }; apply(); }
    else if (event.key === '+' || event.key === '=') zoomAt(1.25);
    else if (event.key === '-') zoomAt(1 / 1.25);
    else if (event.key === '0') reset();
    else return;
    event.preventDefault();
  });

  return {
    render,
    zoomIn: () => zoomAt(1.25),
    zoomOut: () => zoomAt(1 / 1.25),
    reset,
    get view() { return { ...view }; },
    clear() { layoutKey = null; svg = null; viewport = null; container.replaceChildren(); }
  };
}
