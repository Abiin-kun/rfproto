// Evaluation graph: White's winning chances over the game, with markers on key moves.
import { whiteWinPct, CLASSIFICATIONS } from './shared/scoring.js';
import { h } from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const MARKED = new Set(['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder']);

function svg(tag, attrs) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

export class EvalGraph {
  constructor({ review, onSelect }) {
    this.review = review;
    this.onSelect = onSelect;
    this.ply = 0;
    this.el = h('div.graph', { title: 'Click to jump to a move' });
    this.el.addEventListener('click', (e) => {
      const r = this.el.getBoundingClientRect();
      const n = this.review.positions.length - 1;
      const ply = Math.round(((e.clientX - r.left) / r.width) * n);
      this.onSelect(Math.max(0, Math.min(n, ply)));
    });
    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(this.el);
  }

  setPly(ply) {
    this.ply = ply;
    if (this.cursor) {
      const x = this.xOf(ply);
      this.cursor.setAttribute('x1', x);
      this.cursor.setAttribute('x2', x);
    }
  }

  xOf(i) {
    const n = Math.max(1, this.review.positions.length - 1);
    return (i / n) * this.w;
  }

  draw() {
    const w = this.el.clientWidth;
    const hgt = this.el.clientHeight;
    if (!w || !hgt) return;
    this.w = w;
    const yOf = (pct) => hgt - (pct / 100) * hgt;
    const root = svg('svg', { viewBox: `0 0 ${w} ${hgt}`, preserveAspectRatio: 'none' });
    const pts = this.review.positions.map((p, i) => [this.xOf(i), yOf(whiteWinPct(p.eval))]);
    const area = [`0,${hgt}`, ...pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`), `${w},${hgt}`].join(' ');
    root.append(svg('polygon', { points: area, fill: '#f4f4f1' }));
    root.append(svg('line', { x1: 0, x2: w, y1: hgt / 2, y2: hgt / 2, stroke: '#8a877f', 'stroke-width': 1, 'stroke-dasharray': '3 3', opacity: 0.6 }));
    const myColor = this.review.myColor;
    for (const m of this.review.moves) {
      if (!MARKED.has(m.classification)) continue;
      const [x, y] = pts[m.ply];
      const faded = myColor && m.color !== myColor;
      root.append(svg('circle', {
        cx: x, cy: Math.max(5, Math.min(hgt - 5, y)), r: faded ? 3 : 4.5,
        fill: CLASSIFICATIONS[m.classification].color, stroke: '#1f1e1c', 'stroke-width': 1.2, opacity: faded ? 0.65 : 1,
      }));
    }
    this.cursor = svg('line', { x1: 0, x2: 0, y1: 0, y2: hgt, stroke: '#81b64c', 'stroke-width': 2 });
    root.append(this.cursor);
    this.el.replaceChildren(root);
    this.setPly(this.ply);
  }
}
