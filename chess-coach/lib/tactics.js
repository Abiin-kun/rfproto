// Static chess helpers used to explain moves: material, static exchange evaluation (SEE),
// hanging pieces, forks and the material outcome of an engine line.

import { Chess } from 'chess.js';
import { PIECE_VALUES, PIECE_NAMES } from '../public/js/shared/scoring.js';

const SQUARES = [];
for (const r of '87654321') for (const f of 'abcdefgh') SQUARES.push(f + r);

export const other = (c) => (c === 'w' ? 'b' : 'w');
export const colorName = (c) => (c === 'w' ? 'White' : 'Black');

export function material(chess) {
  const m = { w: 0, b: 0 };
  for (const row of chess.board()) for (const p of row) if (p) m[p.color] += PIECE_VALUES[p.type];
  return m;
}

export function uciToMove(uci) {
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.length > 4 ? uci[4] : undefined };
}

/** Plays a UCI move, returning the verbose move or null when it is illegal. */
export function tryMove(chess, uci) {
  try {
    return chess.move(uciToMove(uci));
  } catch {
    return null;
  }
}

const ORDER = (m) => (m.piece === 'k' ? 100 : PIECE_VALUES[m.piece]);

/**
 * Static exchange evaluation: material the side to move can win by starting captures on `square`
 * (0 if capturing does not pay). Uses legal moves, so pins and x-rays are respected.
 */
export function see(chess, square, depth = 0) {
  const target = chess.get(square);
  if (!target || target.color === chess.turn() || depth > 32) return 0;
  const caps = chess.moves({ verbose: true }).filter((m) => m.to === square && m.captured && !m.flags.includes('e')
    && (!m.promotion || m.promotion === 'q'));
  if (caps.length === 0) return 0;
  caps.sort((a, b) => ORDER(a) - ORDER(b));
  const m = caps[0];
  const gain = PIECE_VALUES[target.type] + (m.promotion ? PIECE_VALUES.q - PIECE_VALUES.p : 0);
  chess.move(m);
  const reply = see(chess, square, depth + 1);
  chess.undo();
  return Math.max(0, gain - reply);
}

/**
 * Pieces of `color` that the side to move (the opponent) can win outright, most valuable first.
 * Only meaningful when it is the opponent's turn.
 */
export function hangingPieces(fen, color) {
  const chess = new Chess(fen);
  if (chess.turn() === color) return [];
  const out = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== color || p.type === 'k') continue;
    const gain = see(chess, sq);
    if (gain > 0) {
      const defended = chess.attackers(sq, color).length > 0;
      out.push({ square: sq, piece: p.type, gain, defended });
    }
  }
  return out.sort((a, b) => b.gain - a.gain);
}

/**
 * What the opponent of `color` could win if it were their turn in `fen` (a "null move"), as a map
 * square -> gain. Used to tell a new sacrifice apart from a piece that was already under attack.
 */
export function standingThreats(fen, color) {
  const parts = fen.split(' ');
  parts[1] = other(color);
  parts[3] = '-';
  const out = new Map();
  try {
    const chess = new Chess(parts.join(' '), { skipValidation: true });
    for (const sq of SQUARES) {
      const p = chess.get(sq);
      if (!p || p.color !== color || p.type === 'k') continue;
      const gain = see(chess, sq);
      if (gain > 0) out.set(sq, { piece: p.type, gain });
    }
  } catch {
    // Unusual positions (e.g. in check) simply report no standing threats.
  }
  return out;
}

/**
 * Whether the piece on `square` (just moved by `color`) forks: it attacks at least two enemy targets
 * that are the king, worth more than itself, or undefended (pawns are not counted).
 */
export function forkTargets(fen, square, color) {
  const chess = new Chess(fen);
  const attacker = chess.get(square);
  if (!attacker || attacker.color !== color) return [];
  const enemy = other(color);
  const targets = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== enemy || p.type === 'p') continue;
    if (!chess.attackers(sq, color).includes(square)) continue;
    const undefended = chess.attackers(sq, enemy).length === 0;
    if (p.type === 'k' || PIECE_VALUES[p.type] > PIECE_VALUES[attacker.type] || undefended) {
      targets.push({ square: sq, piece: p.type });
    }
  }
  return targets.length >= 2 ? targets : [];
}

/**
 * Plays an engine line from `fen` and reports its material outcome for the side to move at `fen`:
 * the material balance at the last quiet position (no capture just made or pending, no check)
 * within `maxPlies`, compared to the start.
 */
export function playLine(fen, uciMoves, maxPlies = 8) {
  const chess = new Chess(fen);
  const side = chess.turn();
  const diff = () => {
    const m = material(chess);
    return side === 'w' ? m.w - m.b : m.b - m.w;
  };
  const start = diff();
  const moves = [];
  const diffs = [];
  const checks = [];
  for (const uci of uciMoves.slice(0, Math.max(maxPlies, 12))) {
    const mv = tryMove(chess, uci);
    if (!mv) break;
    moves.push(mv);
    diffs.push(diff());
    checks.push(chess.inCheck());
  }
  let settle = -1;
  const limit = Math.min(moves.length, maxPlies);
  for (let k = 0; k < limit; k++) {
    const quiet = !moves[k].captured && !checks[k] && (k + 1 >= moves.length || !moves[k + 1].captured);
    if (quiet) settle = k;
  }
  if (settle < 0) settle = limit - 1;
  const gain = settle >= 0 ? diffs[settle] - start : 0;
  return { gain, moves, settlePly: settle + 1 };
}

/** SAN for the first `n` moves of a UCI line from `fen`. */
export function lineToSan(fen, uciMoves, n = 12) {
  const chess = new Chess(fen);
  const out = [];
  for (const uci of uciMoves.slice(0, n)) {
    const mv = tryMove(chess, uci);
    if (!mv) break;
    out.push(mv.san);
  }
  return out;
}

/** "18...Bxe5 19.dxe5 Qxd1" style text for a SAN line starting at `fen`. */
export function formatLine(fen, sans, maxMoves = 6) {
  const parts = fen.split(' ');
  let moveNo = +parts[5] || 1;
  let turn = parts[1];
  const out = [];
  sans.slice(0, maxMoves).forEach((san, i) => {
    if (turn === 'w') out.push(`${moveNo}.${san}`);
    else out.push(i === 0 ? `${moveNo}...${san}` : san);
    if (turn === 'b') moveNo++;
    turn = other(turn);
  });
  return out.join(' ');
}

export function materialWords(points) {
  const n = Math.round(points);
  if (n <= 0) return 'nothing';
  if (n === 1) return 'a pawn';
  if (n === 2) return 'two pawns’ worth of material';
  if (n === 3) return 'a piece';
  if (n === 5) return 'a rook’s worth of material';
  if (n >= 8 && n <= 10) return 'about a queen’s worth of material';
  return `about ${n} points of material`;
}

export const pieceName = (t) => PIECE_NAMES[t];
