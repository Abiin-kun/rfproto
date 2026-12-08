// Judging a "retry" attempt: is the user's move as good as (or close to) the engine's best?
import { Chess } from 'chess.js';
import { api } from './api.js';
import { winPctFor } from './shared/scoring.js';

/**
 * How far (in win-percentage points) below the best move an answer may be and still count.
 * Small errors need a precise answer; for big blunders any clearly good move is fine.
 */
export function acceptLoss(originalLoss) {
  if (originalLoss == null) return 5;
  return Math.min(5, Math.max(2, originalLoss / 3));
}

/**
 * @param {object} p
 * @param {string} p.fen position before the move
 * @param {string} p.uci the user's move
 * @param {Array} p.lines stored engine lines for `fen` ({ eval, uci, san }), best first
 * @param {string} [p.mistakeUci] the move originally played in the game (never accepted)
 * @param {number} [p.originalLoss] win-percentage the game move lost
 * @returns {Promise<{ ok: boolean, san: string, loss: number, eval: object, best: object, closer: boolean }>}
 */
export async function judgeMove({ fen, uci, lines, mistakeUci, originalLoss, signal }) {
  const limit = acceptLoss(originalLoss);
  const chess = new Chess(fen);
  const color = chess.turn();
  const mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  const best = lines[0];
  const wpBest = winPctFor(best.eval, color);
  if (uci === mistakeUci) {
    return { ok: false, san: mv.san, loss: null, eval: null, best, same: true };
  }
  if (chess.isCheckmate()) {
    return { ok: true, san: mv.san, loss: 0, eval: { type: 'mate', value: 0, winner: color }, best };
  }
  const known = lines.find((l) => l.uci[0] === uci);
  if (known) {
    const loss = Math.max(0, wpBest - winPctFor(known.eval, color));
    return { ok: loss <= limit, san: mv.san, loss, eval: known.eval, best, closer: originalLoss != null && loss < originalLoss - 1 };
  }
  let evalAfter;
  if (chess.isStalemate() || chess.isInsufficientMaterial() || chess.isDraw()) {
    evalAfter = { type: 'cp', value: 0 };
  } else {
    const res = await api.analyze({ fen: chess.fen(), depth: 16, multipv: 1, movetime: 4000 }, signal);
    const line = res.lines[0];
    if (!line) evalAfter = { type: 'cp', value: 0 };
    else {
      const sign = chess.turn() === 'w' ? 1 : -1;
      evalAfter = { type: line.score.type, value: line.score.value * sign };
    }
  }
  const loss = Math.max(0, wpBest - winPctFor(evalAfter, color));
  return { ok: loss <= limit, san: mv.san, loss, eval: evalAfter, best, closer: originalLoss != null && loss < originalLoss - 1 };
}
