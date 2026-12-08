// Board component: chessground for the pieces, chess.js for legal moves, plus an evaluation bar.
import { Chessground } from 'chessground';
import { Chess } from 'chess.js';
import { h } from './ui.js';
import { whiteWinPct, formatEval } from './shared/scoring.js';

const ROLE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

export function legalDests(chess) {
  const dests = new Map();
  for (const m of chess.moves({ verbose: true })) {
    if (!dests.has(m.from)) dests.set(m.from, []);
    if (!dests.get(m.from).includes(m.to)) dests.get(m.from).push(m.to);
  }
  return dests;
}

export class Board {
  /**
   * @param {object} opts
   * @param {(uci: string) => void} opts.onMove called after the user makes a legal move
   * @param {boolean} [opts.evalBar=true]
   */
  constructor({ onMove, evalBar = true }) {
    this.onMove = onMove;
    this.orientation = 'white';
    this.fen = new Chess().fen();
    this.el = h('div.board-row');
    if (evalBar) {
      this.bar = h('div.evalbar', h('div.white'), h('div.txt.top'), h('div.txt.bottom'));
      this.el.append(this.bar);
    }
    this.wrap = h('div.board-wrap');
    this.el.append(this.wrap);
    this.cg = Chessground(this.wrap, {
      fen: this.fen,
      orientation: this.orientation,
      coordinates: true,
      animation: { enabled: true, duration: 180 },
      highlight: { lastMove: true, check: true },
      movable: { free: false, color: undefined, showDests: true, events: { after: (o, d) => this.handleMove(o, d) } },
      premovable: { enabled: false },
      draggable: { enabled: true, showGhost: true },
      drawable: { enabled: true, visible: true, defaultSnapToValidMove: true },
    });
    // chessground measures its container; re-measure when the layout changes size.
    this.resizeObserver = new ResizeObserver(() => this.cg.redrawAll());
    this.resizeObserver.observe(this.wrap);
  }

  /**
   * Shows a position. `interactive` lets the side to move (or only `onlyColor`) make moves.
   */
  set({ fen, lastMove, shapes = [], interactive = true, onlyColor = null }) {
    this.fen = fen;
    const chess = new Chess(fen);
    const turn = chess.turn() === 'w' ? 'white' : 'black';
    const canMove = interactive && !chess.isGameOver() && (!onlyColor || onlyColor === chess.turn());
    this.cg.set({
      fen,
      turnColor: turn,
      check: chess.inCheck() ? turn : false,
      lastMove: lastMove ? [lastMove.slice(0, 2), lastMove.slice(2, 4)] : undefined,
      movable: { color: canMove ? turn : undefined, dests: canMove ? legalDests(chess) : new Map() },
    });
    this.cg.setAutoShapes(shapes);
  }

  setShapes(shapes) {
    this.cg.setAutoShapes(shapes);
  }

  setOrientation(color) {
    this.orientation = color === 'b' || color === 'black' ? 'black' : 'white';
    this.cg.set({ orientation: this.orientation });
    if (this.bar) this.bar.classList.toggle('flipped', this.orientation === 'black');
    if (this.lastEval !== undefined) this.setEval(this.lastEval);
  }

  flip() {
    this.setOrientation(this.orientation === 'white' ? 'black' : 'white');
  }

  setEval(ev) {
    this.lastEval = ev;
    if (!this.bar) return;
    const white = ev ? whiteWinPct(ev) : 50;
    const pct = Math.max(2, Math.min(98, white));
    this.bar.querySelector('.white').style.height = `${pct}%`;
    const txt = ev ? formatEval(ev).replace(/^[+−-]/, '') : '';
    const whiteAhead = white >= 50;
    // Put the number on the side that is better, at the end nearest that side's pieces.
    const bottomIsWhite = this.orientation === 'white';
    const atBottom = whiteAhead === bottomIsWhite;
    const top = this.bar.querySelector('.txt.top');
    const bottom = this.bar.querySelector('.txt.bottom');
    top.textContent = atBottom ? '' : txt;
    bottom.textContent = atBottom ? txt : '';
    // Text colour must contrast with the bar section it sits on.
    const onWhite = (sideIsBottom) => (sideIsBottom ? bottomIsWhite : !bottomIsWhite);
    bottom.style.color = onWhite(true) ? '#333' : '#eee';
    top.style.color = onWhite(false) ? '#333' : '#eee';
  }

  async handleMove(orig, dest) {
    const chess = new Chess(this.fen);
    const piece = chess.get(orig);
    let promotion = '';
    if (piece?.type === 'p' && (dest[1] === '8' || dest[1] === '1')) {
      promotion = await this.pickPromotion(piece.color);
      if (!promotion) {
        this.set({ fen: this.fen });
        return;
      }
    }
    this.onMove?.(orig + dest + promotion);
  }

  pickPromotion(color) {
    return new Promise((resolve) => {
      const colorName = color === 'w' ? 'white' : 'black';
      const box = h('div', {
        style: {
          position: 'absolute', inset: '0', background: 'rgba(0,0,0,.55)', display: 'grid', placeItems: 'center', zIndex: 20,
        },
      });
      const row = h('div.cg-wrap', { style: { display: 'flex', gap: '8px', width: 'auto', height: 'auto', background: '#2a2926', padding: '10px', borderRadius: '10px' } });
      for (const p of ['q', 'r', 'b', 'n']) {
        const btn = h('button', {
          style: { width: '72px', height: '72px', border: '1px solid #555', borderRadius: '8px', background: '#eeeed2', cursor: 'pointer', position: 'relative', padding: 0 },
          title: ROLE[p],
          onclick: (e) => { e.stopPropagation(); box.remove(); resolve(p); },
        });
        const pieceEl = document.createElement('piece');
        pieceEl.className = `${ROLE[p]} ${colorName}`;
        Object.assign(pieceEl.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', backgroundSize: 'cover' });
        btn.append(pieceEl);
        row.append(btn);
      }
      box.append(row);
      box.addEventListener('click', () => { box.remove(); resolve(null); });
      this.wrap.append(box);
    });
  }
}

/** Arrow for a UCI move. */
export function arrow(uci, brush = 'green') {
  return { orig: uci.slice(0, 2), dest: uci.slice(2, 4), brush };
}
