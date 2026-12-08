// Shared by the server (review pipeline) and the browser (rendering).
// Evaluations are always stored from White's point of view:
//   { type: 'cp', value: 34 }        White is up 0.34 pawns
//   { type: 'mate', value: -3 }      Black mates in 3
//   { type: 'mate', value: 0, winner: 'w' }   the game is over: White delivered mate

export const CLASSIFICATIONS = {
  brilliant:  { label: 'Brilliant',  symbol: '!!', color: '#1fb5ad', good: true },
  great:      { label: 'Great',      symbol: '!',  color: '#5b8bd6', good: true },
  best:       { label: 'Best',       symbol: '★',  color: '#81b64c', good: true },
  excellent:  { label: 'Excellent',  symbol: '✓✓', color: '#81b64c', good: true },
  good:       { label: 'Good',       symbol: '✓',  color: '#95b776', good: true },
  book:       { label: 'Book',       symbol: '📖', color: '#a88b6a', good: true },
  forced:     { label: 'Forced',     symbol: '→',  color: '#95b776', good: true },
  inaccuracy: { label: 'Inaccuracy', symbol: '?!', color: '#f2c14e', good: false },
  mistake:    { label: 'Mistake',    symbol: '?',  color: '#e8873a', good: false },
  miss:       { label: 'Miss',       symbol: '✕',  color: '#ee6b55', good: false },
  blunder:    { label: 'Blunder',    symbol: '??', color: '#d63b35', good: false },
};

// Order used by the summary table.
export const CLASS_ORDER = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced',
  'inaccuracy', 'mistake', 'miss', 'blunder'];

export const BAD_CLASSES = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

// Win-percentage loss thresholds (0-100 scale) for a move that is not the engine's top choice.
export const THRESHOLDS = { excellent: 2, good: 5, inaccuracy: 10, mistake: 20 };

const CP_CLAMP = 1000;

/** Win chance for White (0-100) from a centipawn score (the Lichess model). */
export function winPctFromCp(cp) {
  const c = Math.max(-CP_CLAMP, Math.min(CP_CLAMP, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}

/** Win chance for White (0-100) for an evaluation object. */
export function whiteWinPct(ev) {
  if (!ev) return 50;
  if (ev.type === 'mate') {
    if (ev.value > 0) return 100;
    if (ev.value < 0) return 0;
    return ev.winner === 'w' ? 100 : ev.winner === 'b' ? 0 : 50;
  }
  return winPctFromCp(ev.value);
}

/** Win chance (0-100) for the given color. */
export function winPctFor(ev, color) {
  const w = whiteWinPct(ev);
  return color === 'w' ? w : 100 - w;
}

/** Accuracy of a single move (0-100) from the win-percentage it gave away (the Lichess model). */
export function moveAccuracy(winPctLoss) {
  const loss = Math.max(0, winPctLoss);
  const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * loss) - 3.166924740191411 + 1;
  return Math.max(0, Math.min(100, raw));
}

function stdDev(xs) {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return Math.sqrt(variance);
}

/**
 * Game accuracy per color, following the Lichess approach: the mean of a volatility-weighted
 * mean and a harmonic mean of the move accuracies.
 * @param {number[]} whiteWinPcts White's win chance at every position, starting with the initial one.
 * @param {string} firstMover 'w' or 'b': the side that played the first move.
 * @param {number[]} accuracies accuracy of move i (move i leads from position i to i+1).
 */
export function gameAccuracy(whiteWinPcts, firstMover, accuracies) {
  const result = { w: null, b: null };
  const n = accuracies.length;
  if (n === 0) return result;
  const windowSize = Math.max(2, Math.min(8, Math.floor(n / 10)));
  const windows = [];
  const firstWindow = whiteWinPcts.slice(0, windowSize);
  for (let i = 0; i < Math.min(windowSize, whiteWinPcts.length) - 2; i++) windows.push(firstWindow);
  for (let i = 0; i + windowSize <= whiteWinPcts.length; i++) windows.push(whiteWinPcts.slice(i, i + windowSize));
  if (windows.length === 0) windows.push(whiteWinPcts);
  const weights = [];
  for (let i = 0; i < n; i++) {
    const win = windows[Math.min(i, windows.length - 1)];
    weights.push(Math.max(0.5, Math.min(12, stdDev(win))));
  }
  for (const color of ['w', 'b']) {
    const idx = [];
    for (let i = 0; i < n; i++) {
      const mover = i % 2 === 0 ? firstMover : (firstMover === 'w' ? 'b' : 'w');
      if (mover === color) idx.push(i);
    }
    if (idx.length === 0) continue;
    let ws = 0, wsum = 0, inv = 0;
    for (const i of idx) {
      ws += accuracies[i] * weights[i];
      wsum += weights[i];
      inv += 1 / Math.max(accuracies[i], 1);
    }
    const weighted = ws / wsum;
    const harmonic = idx.length / inv;
    result[color] = Math.round(((weighted + harmonic) / 2) * 10) / 10;
  }
  return result;
}

/** Compact evaluation text from White's view: "+1.25", "-0.40", "M3", "-M2", "1-0". */
export function formatEval(ev) {
  if (!ev) return '…';
  if (ev.type === 'mate') {
    if (ev.value === 0) return ev.winner === 'w' ? '1-0' : ev.winner === 'b' ? '0-1' : '½-½';
    return (ev.value > 0 ? 'M' : '−M') + Math.abs(ev.value);
  }
  const p = ev.value / 100;
  return (p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p).toFixed(2);
}

/** Evaluation text from one side's point of view, for sentences ("+1.2 for you"). */
export function formatEvalFor(ev, color) {
  if (!ev) return '…';
  const flipped = color === 'w' ? ev : (ev.type === 'mate'
    ? { type: 'mate', value: -ev.value, winner: ev.winner === 'w' ? 'b' : ev.winner === 'b' ? 'w' : ev.winner }
    : { type: 'cp', value: -ev.value });
  if (flipped.type === 'mate' && flipped.value === 0) return flipped.winner === color ? 'checkmate' : 'mated';
  return formatEval(flipped);
}

export const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
export const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
