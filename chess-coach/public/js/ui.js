// Small DOM helpers shared by the views.
import { CLASSIFICATIONS } from './shared/scoring.js';

/** h('div.card#id', {attrs}, ...children) — a tiny element builder. */
export function h(tag, attrs, ...children) {
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(tag);
  const el = document.createElement(m[1] || 'div');
  for (const part of (m[2] || '').match(/[.#][\w-]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clsIcon(cls, size = '') {
  const meta = CLASSIFICATIONS[cls];
  if (!meta) return null;
  return h(`span.cls-icon${size ? '.' + size : ''}`, { style: { background: meta.color }, title: meta.label }, meta.symbol);
}

/** SVG badge drawn on the board square of the last move (chessground customSvg, 100x100 box). */
export function badgeSvg(cls) {
  const meta = CLASSIFICATIONS[cls];
  if (!meta) return '';
  const sym = meta.symbol === '📖' ? 'B' : meta.symbol;
  const size = sym.length > 1 ? 15 : 19;
  return `<g transform="translate(78 4)"><circle cx="11" cy="11" r="15" fill="${meta.color}" stroke="#fff" stroke-width="2.5"/>`
    + `<text x="11" y="11" text-anchor="middle" dominant-baseline="central" font-family="system-ui, sans-serif" font-weight="800" font-size="${size}" fill="#fff">${sym}</text></g>`;
}

let toastTimer;
export function toast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3000);
}

export function fmtClock(sec) {
  if (sec == null) return '';
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s - h * 3600 - m * 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(Math.floor(r)).padStart(2, '0')}`;
  if (s < 20) return `0:${r.toFixed(1).padStart(4, '0')}`;
  return `${m}:${String(Math.floor(r)).padStart(2, '0')}`;
}

export function fmtDate(d) {
  if (!d || (typeof d === 'string' && d.includes('?'))) return '';
  if (typeof d === 'number') return new Date(d * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(d);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return d;
}

export function resultFor(result, color) {
  if (result === '1/2-1/2') return 'draw';
  if (result === '1-0') return color === 'w' ? 'win' : 'loss';
  if (result === '0-1') return color === 'b' ? 'win' : 'loss';
  return null;
}

export function resultBadge(kind) {
  if (!kind) return h('span.muted', '–');
  return h(`span.res.${kind}`, kind === 'win' ? 'W' : kind === 'loss' ? 'L' : 'D');
}

/** "12." or "12…" prefix for a move. */
export function moveLabel(m) {
  return `${m.moveNumber}${m.color === 'w' ? '.' : '…'} ${m.san}`;
}

export const TAG_LABELS = {
  hangsPiece: 'Left a piece hanging',
  allowsMate: 'Allowed checkmate',
  missedMate: 'Missed a checkmate',
  allowsFork: 'Allowed a fork',
  missedFork: 'Missed a fork',
  missedCapture: 'Missed free material',
  missedTactic: 'Missed a winning tactic',
  losesMaterial: 'Lost material to a tactic',
};
