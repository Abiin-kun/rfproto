// Game review: runs the engine over every position of a game, classifies each move the way
// chess.com's Game Review does (Brilliant ... Blunder), computes accuracy, and writes a short
// explanation of each important moment.

import { Chess, DEFAULT_POSITION } from 'chess.js';
import {
  winPctFor, whiteWinPct, moveAccuracy, gameAccuracy, formatEvalFor, THRESHOLDS, BAD_CLASSES,
  CLASS_ORDER, PIECE_VALUES,
} from '../public/js/shared/scoring.js';
import {
  see, hangingPieces, standingThreats, forkTargets, playLine, lineToSan, formatLine, materialWords, pieceName,
  other, colorName,
} from './tactics.js';
import { isBookPosition, openingName } from './openings.js';

export const PRESETS = {
  fast: { depth: 12, movetime: 2000, label: 'Fast' },
  standard: { depth: 16, movetime: 5000, label: 'Standard' },
  deep: { depth: 20, movetime: 15000, label: 'Deep' },
};

/** Engine score (side to move) to a White-POV evaluation object. */
export function toWhitePov(score, turn) {
  const sign = turn === 'w' ? 1 : -1;
  return { type: score.type, value: score.value * sign };
}

function parseClock(comment) {
  const m = /\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/.exec(comment || '');
  if (!m) return null;
  return +m[1] * 3600 + +m[2] * 60 + +m[3];
}

/** Parses a PGN and returns everything the review needs. Throws a readable error on bad input. */
export function parseGame(pgn) {
  const chess = new Chess();
  try {
    chess.loadPgn(pgn.trim());
  } catch (err) {
    throw new Error(`Could not read this PGN: ${err.message}`);
  }
  const headers = chess.getHeaders();
  const variant = (headers.Variant || '').toLowerCase();
  if (variant && variant !== 'standard') throw new Error(`The ${headers.Variant} variant is not supported.`);
  const history = chess.history({ verbose: true });
  if (history.length === 0) throw new Error('This game has no moves to review.');
  const initialFen = history[0].before;
  const clocks = new Map();
  for (const c of chess.getComments()) clocks.set(c.fen, parseClock(c.comment));
  return { headers, history, initialFen, clocks };
}

function phaseOf(chess, ply, inBook) {
  let pieces = 0;
  let queens = 0;
  for (const row of chess.board()) {
    for (const p of row) {
      if (p && p.type !== 'p' && p.type !== 'k') pieces++;
      if (p && p.type === 'q') queens++;
    }
  }
  if (pieces <= 6 || (queens === 0 && pieces <= 8)) return 'endgame';
  if (inBook || ply <= 20) return 'opening';
  return 'middlegame';
}

function lineInfo(fen, line, turn) {
  return {
    eval: toWhitePov(line.score, turn),
    uci: line.pv.slice(0, 16),
    san: lineToSan(fen, line.pv, 16),
    depth: line.depth,
  };
}

/** Runs the engine on every position. Calls onProgress(done, total). */
export async function analysePositions({ game, engine, preset, signal, onProgress }) {
  const { history, initialFen } = game;
  const ucis = history.map((m) => m.lan);
  const fens = [initialFen, ...history.map((m) => m.after)];
  const replay = new Chess(initialFen);
  const terminal = [];
  for (let i = 0; i < fens.length; i++) {
    if (i > 0) replay.move({ from: history[i - 1].from, to: history[i - 1].to, promotion: history[i - 1].promotion });
    let t = null;
    if (replay.isCheckmate()) t = { type: 'mate', value: 0, winner: other(replay.turn()) };
    else if (replay.isStalemate() || replay.isInsufficientMaterial()) t = { type: 'cp', value: 0 };
    else if (i === fens.length - 1 && replay.isDraw()) t = { type: 'cp', value: 0 };
    terminal.push(t);
  }
  await engine.newGame();
  const standardStart = initialFen === DEFAULT_POSITION;
  const positions = [];
  for (let i = 0; i < fens.length; i++) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fen = fens[i];
    const turn = fen.split(' ')[1];
    if (terminal[i]) {
      positions.push({ fen, eval: terminal[i], lines: [], terminal: true });
    } else {
      const res = await engine.analyze({
        fen: standardStart ? undefined : initialFen,
        moves: ucis.slice(0, i),
        depth: preset.depth,
        movetime: preset.movetime,
        multipv: 2,
        signal,
      });
      if (res.lines.length === 0) {
        // The engine found no move: treat as a draw rather than failing the review.
        positions.push({ fen, eval: { type: 'cp', value: 0 }, lines: [] });
      } else {
        const lines = res.lines.slice(0, 2).map((l) => lineInfo(fen, l, turn));
        positions.push({ fen, eval: lines[0].eval, lines });
      }
    }
    onProgress?.(i + 1, fens.length);
  }
  return positions;
}

function isSacrifice(move, fenAfter) {
  const capturedValue = move.captured ? PIECE_VALUES[move.captured] : 0;
  // Pieces that were already attacked before the move are not offered by this move.
  const before = standingThreats(move.before, move.color);
  const hanging = hangingPieces(fenAfter, move.color).filter((h) => PIECE_VALUES[h.piece] >= 3
    && !(before.has(h.square) && before.get(h.square).piece === h.piece && before.get(h.square).gain >= h.gain));
  if (hanging.length === 0) return null;
  const top = hanging[0];
  if (top.gain >= 3 && top.gain - capturedValue >= 2) return top;
  return null;
}

/** Moves that any player would find: recaptures, even or winning trades, taking free material, rescuing an attacked piece. */
function isObviousMove(move, prevMove) {
  if (standingThreats(move.before, move.color).has(move.from)) return true;
  if (!move.captured) return false;
  if (prevMove && prevMove.to === move.to && prevMove.captured) return true;
  if (PIECE_VALUES[move.captured] >= PIECE_VALUES[move.piece]) return true;
  const chess = new Chess(move.before);
  return see(chess, move.to) >= PIECE_VALUES[move.captured];
}

const mateFor = (ev, color) => ev.type === 'mate' && (ev.value === 0 ? ev.winner === color : (ev.value > 0) === (color === 'w'));

/** Describes why a bad move was bad and what was better. Returns { tags, text }. */
function explainBad(rec, prevPos, pos, prevRec) {
  const c = rec.color;
  const opp = other(c);
  const tags = [];
  const sentences = [];
  const best = prevPos.lines[0];
  const bestSan = best?.san[0];
  const refutation = pos.lines[0];
  const bestText = best ? formatLine(prevPos.fen, best.san, 6) : '';

  // Facts about the position after the move.
  const allowsMate = mateFor(pos.eval, opp) && pos.eval.value !== 0 && !mateFor(prevPos.eval, opp);
  const missedMate = mateFor(prevPos.eval, c) && !mateFor(pos.eval, c);
  const hanging = hangingPieces(pos.fen, c);
  const refFirst = refutation?.uci[0];
  const hangTarget = refFirst ? hanging.find((h) => h.square === refFirst.slice(2, 4)) : null;
  const bestPlay = best ? playLine(prevPos.fen, best.uci, 9) : null; // material the mover wins in the best line
  // Material outcome of the move actually played followed by the opponent's best reply,
  // measured from the position before the move so that ordinary trades count as even.
  const playedPlay = playLine(prevPos.fen, [rec.uci, ...(refutation?.uci || [])], 9);
  const bestGain = bestPlay?.gain ?? 0;
  const lostMaterial = -playedPlay.gain; // > 0 when the mover ends up behind in material
  const lostVsBest = bestGain - playedPlay.gain;
  const refPlies = Math.max(2, playedPlay.settlePly - 1);

  let forkAfter = [];
  if (refFirst && !allowsMate) {
    const chess = new Chess(pos.fen);
    const mv = chess.moves({ verbose: true }).find((m) => m.lan === refFirst);
    if (mv) forkAfter = forkTargets(mv.after, mv.to, opp);
  }
  let forkBest = [];
  if (best?.uci[0]) {
    const chess = new Chess(prevPos.fen);
    const mv = chess.moves({ verbose: true }).find((m) => m.lan === best.uci[0]);
    if (mv) forkBest = forkTargets(mv.after, mv.to, c);
  }
  const oppHangingBefore = hangingPieces(prevPos.fen, opp);
  const bestCapturesHanging = best?.uci[0]
    ? oppHangingBefore.find((h) => h.square === best.uci[0].slice(2, 4))
    : null;

  if (allowsMate) {
    tags.push('allowsMate');
    const n = Math.abs(pos.eval.value);
    sentences.push(`This allows checkmate in ${n}: ${formatLine(pos.fen, refutation.san, Math.min(2 * n - 1, 9))}.`);
  } else if (missedMate) {
    tags.push('missedMate');
    const n = Math.abs(prevPos.eval.value);
    sentences.push(n === 1
      ? `You missed checkmate in one: ${formatLine(prevPos.fen, best.san, 1)}.`
      : `You had checkmate in ${n}, starting with ${bestSan}: ${formatLine(prevPos.fen, best.san, Math.min(2 * n - 1, 9))}.`);
  } else if (refutation && lostMaterial >= 1 && lostVsBest >= 1) {
    // Only blame a hanging piece when it is what actually gets lost (not a pawn that opens a bigger attack).
    if (hangTarget && Math.abs(PIECE_VALUES[hangTarget.piece] - lostMaterial) <= 1) {
      tags.push('hangsPiece');
      const name = pieceName(hangTarget.piece);
      const where = hangTarget.square === rec.to
        ? `puts your ${name} on ${hangTarget.square} where it can be won`
        : `leaves your ${name} on ${hangTarget.square} ${hangTarget.defended ? 'insufficiently defended' : 'hanging'}`;
      sentences.push(`This ${where}: ${formatLine(pos.fen, refutation.san, refPlies)}.`);
    } else if (forkAfter.length && lostMaterial >= 2) {
      tags.push('allowsFork');
      const names = forkAfter.map((t) => `${t.piece === 'k' ? 'king' : pieceName(t.piece)} on ${t.square}`);
      sentences.push(`This allows a fork with ${formatLine(pos.fen, refutation.san, 1)}, hitting your ${names.slice(0, -1).join(', ')} and ${names.at(-1)}: ${formatLine(pos.fen, refutation.san, refPlies)}.`);
    } else {
      tags.push('losesMaterial');
      sentences.push(`${colorName(opp)} can win ${materialWords(lostMaterial)}: ${formatLine(pos.fen, refutation.san, refPlies)}.`);
    }
  }

  if (tags.length === 0 && refutation && ['mistake', 'blunder', 'miss'].includes(rec.classification)) {
    sentences.push(`${colorName(opp)}'s strongest reply is ${formatLine(pos.fen, refutation.san, 5)}.`);
  }

  if (!missedMate && best && rec.uci !== best.uci[0]) {
    if (forkBest.length && bestGain >= 2 && lostVsBest >= 2) {
      tags.push('missedFork');
      const names = forkBest.map((t) => (t.piece === 'k' ? 'king' : pieceName(t.piece)));
      sentences.push(`You missed the fork ${bestSan}, attacking the ${names.join(' and ')} and winning ${materialWords(bestGain)}: ${bestText}.`);
    } else if (bestCapturesHanging && bestGain >= 1 && lostVsBest >= 1) {
      tags.push('missedCapture');
      sentences.push(`The ${pieceName(bestCapturesHanging.piece)} on ${bestCapturesHanging.square} was there for the taking: ${bestSan} wins ${materialWords(bestGain)}.`);
    } else if (bestGain >= 2 && lostVsBest >= 2) {
      tags.push('missedTactic');
      sentences.push(`You missed a tactic: ${bestText}, winning ${materialWords(bestGain)}.`);
    } else {
      sentences.push(`The best move was ${bestSan}: ${bestText}.`);
    }
  }

  if (rec.classification === 'miss' && prevRec) {
    sentences.unshift(`Your opponent's ${prevRec.san} was a ${prevRec.classification}, but this move does not take advantage of it.`);
  }
  if (sentences.length === 0) sentences.push('This makes your position worse.');
  sentences.push(`Evaluation for ${colorName(c)}: ${formatEvalFor(prevPos.eval, c)} → ${formatEvalFor(pos.eval, c)}.`);
  return { tags, text: sentences.join(' ') };
}

function explainGood(rec, prevPos, pos, extra) {
  const best = prevPos.lines[0];
  const bestSan = best?.san[0];
  switch (rec.classification) {
    case 'book':
      return extra.opening ? `Book move: ${extra.opening.name} (${extra.opening.eco}).` : 'A known opening move.';
    case 'forced':
      return 'The only legal move.';
    case 'brilliant': {
      const s = extra.sacrifice;
      return `Brilliant! You offer your ${pieceName(s.piece)} on ${s.square}, and taking it does not work out for your opponent. `
        + (pos.lines[0] ? `Engine line: ${formatLine(pos.fen, pos.lines[0].san, 6)}.` : '');
    }
    case 'great':
      return `Great move — the only move that keeps your ${winPctFor(pos.eval, rec.color) >= 60 ? 'advantage' : 'position together'}. `
        + `The next best, ${prevPos.lines[1].san[0]}, is clearly worse (${formatEvalFor(prevPos.lines[1].eval, rec.color)}).`;
    case 'best':
      if (pos.terminal && pos.eval.type === 'mate') return 'Checkmate!';
      return 'The best move in this position.';
    case 'excellent':
    case 'good': {
      const fasterMate = mateFor(prevPos.eval, rec.color) && mateFor(pos.eval, rec.color)
        && Math.abs(prevPos.eval.value) <= Math.abs(pos.eval.value);
      if (mateFor(prevPos.eval, rec.color) && !mateFor(pos.eval, rec.color)) {
        const n = Math.abs(prevPos.eval.value);
        return `Still winning, but you missed checkmate in ${n === 1 ? 'one' : n}: ${formatLine(prevPos.fen, best.san, 2 * n - 1)}.`;
      }
      if (fasterMate) {
        return `Still winning, but ${bestSan} was faster: checkmate in ${Math.abs(prevPos.eval.value)} (${formatLine(prevPos.fen, best.san, 2 * Math.abs(prevPos.eval.value) - 1)}).`;
      }
      return rec.classification === 'excellent'
        ? `Excellent — almost as strong as the engine's choice, ${bestSan}.`
        : `A good move. ${bestSan} was a little more precise: ${formatLine(prevPos.fen, best.san, 6)}.`;
    }
    default:
      return '';
  }
}

function classifyMove({ rec, prevPos, pos, prevRec, legalCount, stillBook }) {
  const c = rec.color;
  const best = prevPos.lines[0];
  const isTop = !!best && best.uci[0] === rec.uci;
  const sameAsTop = !isTop && !!best && prevPos.lines[1] && prevPos.lines[1].uci[0] === rec.uci
    && prevPos.lines[1].eval.type === best.eval.type && prevPos.lines[1].eval.value === best.eval.value;
  const wpBefore = winPctFor(prevPos.eval, c);
  const wpAfter = winPctFor(pos.eval, c);
  const deliversMate = pos.terminal && mateFor(pos.eval, c);
  const loss = stillBook || isTop || sameAsTop || deliversMate ? 0 : Math.max(0, wpBefore - wpAfter);
  const extra = {};

  let cls;
  if (stillBook) cls = 'book';
  else if (legalCount === 1) cls = 'forced';
  else if (deliversMate || isTop || sameAsTop) cls = 'best';
  else if (loss <= THRESHOLDS.excellent) cls = 'excellent';
  else if (loss <= THRESHOLDS.good) cls = 'good';
  else if (loss <= THRESHOLDS.inaccuracy) cls = 'inaccuracy';
  else if (loss <= THRESHOLDS.mistake) cls = 'mistake';
  else cls = 'blunder';

  // Brilliant: a sound piece sacrifice that is the best (or nearly best) move.
  if ((cls === 'best' || cls === 'excellent') && !deliversMate && legalCount > 1) {
    const sac = isSacrifice(rec.move, pos.fen);
    if (sac && wpAfter >= 45 && (wpBefore <= 95 || mateFor(pos.eval, c))) {
      cls = 'brilliant';
      extra.sacrifice = sac;
    }
  }
  // Great: the only move that keeps the result; every alternative is clearly worse.
  if (cls === 'best' && isTop && !deliversMate && prevPos.lines[1]) {
    const wpSecond = winPctFor(prevPos.lines[1].eval, c);
    const wpBest = winPctFor(best.eval, c);
    if (wpBest - wpSecond >= 10 && wpSecond <= 75 && !isObviousMove(rec.move, prevRec?.move)) {
      cls = 'great';
    }
  }
  // Miss: the opponent just erred and this move lets the chance go without losing more.
  if ((cls === 'mistake' || cls === 'blunder') && prevRec && ['mistake', 'blunder'].includes(prevRec.classification)) {
    const wpBeforeTheirError = 100 - prevRec.wpBeforeForMover;
    if (wpAfter >= wpBeforeTheirError - 5) cls = 'miss';
  }
  return { cls, loss, wpBefore, wpAfter, extra };
}

/** Builds the complete review from a parsed game and engine output. */
export function buildReview({ game, positions, preset, meta = {} }) {
  const { headers, history, clocks } = game;
  const moves = [];
  let stillBook = true;
  let opening = null;
  const chess = new Chess(game.initialFen);
  const tc = /^(\d+)(?:\+(\d+))?$/.exec(headers.TimeControl || '');
  const increment = tc ? +(tc[2] || 0) : 0;
  const lastClock = { w: tc ? +tc[1] : null, b: tc ? +tc[1] : null };

  for (let i = 0; i < history.length; i++) {
    const mv = history[i];
    const prevPos = positions[i];
    const pos = positions[i + 1];
    const legalCount = chess.moves().length;
    const phase = phaseOf(chess, i + 1, stillBook && isBookPosition(mv.after));
    chess.move({ from: mv.from, to: mv.to, promotion: mv.promotion });

    const inBookNow = stillBook && isBookPosition(mv.after);
    if (inBookNow) {
      const name = openingName(mv.after);
      if (name) opening = name;
    } else {
      stillBook = false;
    }

    const rec = {
      ply: i + 1,
      moveNumber: +mv.before.split(' ')[5],
      color: mv.color,
      san: mv.san,
      uci: mv.lan,
      from: mv.from,
      to: mv.to,
      piece: mv.piece,
      captured: mv.captured || null,
      fenBefore: mv.before,
      fenAfter: mv.after,
      phase,
      move: mv,
    };

    const clock = clocks.get(mv.after);
    if (clock != null) {
      rec.clock = clock;
      if (lastClock[mv.color] != null) rec.timeSpent = Math.max(0, Math.round((lastClock[mv.color] - clock + increment) * 10) / 10);
      lastClock[mv.color] = clock;
    }

    const prevRec = moves[i - 1];
    const { cls, loss, wpBefore, wpAfter, extra } = classifyMove({ rec, prevPos, pos, prevRec, legalCount, stillBook: inBookNow });
    rec.classification = cls;
    rec.winPctLoss = Math.round(loss * 10) / 10;
    rec.accuracy = Math.round(moveAccuracy(loss) * 10) / 10;
    rec.wpBeforeForMover = wpBefore;
    rec.wpAfterForMover = wpAfter;
    rec.evalBefore = prevPos.eval;
    rec.evalAfter = pos.eval;
    rec.best = prevPos.lines[0] ? { uci: prevPos.lines[0].uci[0], san: prevPos.lines[0].san[0] } : null;

    if (BAD_CLASSES.has(cls)) {
      const { tags, text } = explainBad(rec, prevPos, pos, prevRec);
      rec.tags = tags;
      rec.explanation = text;
    } else {
      rec.tags = cls === 'brilliant' ? ['sacrifice'] : [];
      rec.explanation = explainGood(rec, prevPos, pos, { ...extra, opening: inBookNow ? openingName(mv.after) || opening : null });
    }
    moves.push(rec);
  }

  for (const m of moves) delete m.move;

  const firstMover = history[0].color;
  const accuracy = gameAccuracy(positions.map((p) => whiteWinPct(p.eval)), firstMover, moves.map((m) => m.accuracy));
  const counts = { w: {}, b: {} };
  for (const c of ['w', 'b']) for (const k of CLASS_ORDER) counts[c][k] = 0;
  for (const m of moves) counts[m.color][m.classification]++;

  const phases = {};
  for (const c of ['w', 'b']) {
    phases[c] = {};
    for (const ph of ['opening', 'middlegame', 'endgame']) {
      const list = moves.filter((m) => m.color === c && m.phase === ph);
      phases[c][ph] = list.length ? Math.round((list.reduce((a, m) => a + m.accuracy, 0) / list.length) * 10) / 10 : null;
    }
  }

  const result = headers.Result || '*';
  const players = {
    w: { name: headers.White || 'White', rating: headers.WhiteElo && headers.WhiteElo !== '?' ? +headers.WhiteElo : null },
    b: { name: headers.Black || 'Black', rating: headers.BlackElo && headers.BlackElo !== '?' ? +headers.BlackElo : null },
  };

  return {
    version: 1,
    id: meta.id,
    source: meta.source || 'pgn',
    url: meta.url || headers.Link || null,
    reviewedAt: new Date().toISOString(),
    preset: preset.key,
    depth: preset.depth,
    engine: meta.engine || null,
    headers,
    players,
    result,
    termination: headers.Termination || null,
    date: [headers.UTCDate, headers.Date].find((d) => d && !d.includes('?')) || null,
    timeControl: headers.TimeControl || null,
    timeClass: meta.timeClass || null,
    chesscomAccuracy: meta.chesscomAccuracy || null,
    myColor: meta.myColor || null,
    opening: opening ? { eco: opening.eco, name: opening.name } : (headers.ECO ? { eco: headers.ECO, name: headers.Opening || headers.ECO } : null),
    initialFen: game.initialFen,
    positions,
    moves,
    accuracy,
    counts,
    phases,
    takeaways: takeaways(moves, meta.myColor),
  };
}

const TAG_LESSONS = {
  hangsPiece: 'Before each move, check what your move leaves undefended — you left material hanging',
  allowsMate: 'Check your king’s safety: look at every check your opponent can give after your move',
  missedMate: 'When the enemy king is exposed, look for checks first — you missed a forced mate',
  allowsFork: 'Watch for knight and queen forks against your king and loose pieces',
  missedFork: 'Look for forks: one piece attacking two targets at once',
  missedCapture: 'Your opponent left material hanging and you did not take it',
  missedTactic: 'You missed a tactic that won material — scan for checks, captures and threats',
  losesMaterial: 'Some moves allowed your opponent to win material by force',
};

/** Short, factual lessons for one player (default: the side with more errors is not assumed). */
export function takeaways(moves, color) {
  const sides = color ? [color] : ['w', 'b'];
  const out = [];
  for (const c of sides) {
    const mine = moves.filter((m) => m.color === c);
    const bad = mine.filter((m) => BAD_CLASSES.has(m.classification));
    const tagCounts = {};
    for (const m of bad) for (const t of m.tags || []) tagCounts[t] = (tagCounts[t] || 0) + 1;
    const lessons = Object.entries(tagCounts).sort((a, b) => b[1] - a[1])
      .map(([tag, n]) => ({ tag, count: n, text: TAG_LESSONS[tag] }));
    const worst = [...mine].sort((a, b) => b.winPctLoss - a.winPctLoss)[0];
    const phaseBad = {};
    for (const m of bad) phaseBad[m.phase] = (phaseBad[m.phase] || 0) + 1;
    const time = mine.filter((m) => m.timeSpent != null);
    const fast = bad.filter((m) => m.timeSpent != null && m.timeSpent < 3 && ['mistake', 'blunder', 'miss'].includes(m.classification));
    out.push({
      color: c,
      lessons,
      worst: worst && worst.winPctLoss >= THRESHOLDS.inaccuracy ? { ply: worst.ply, san: worst.san, classification: worst.classification } : null,
      errorsByPhase: phaseBad,
      quickErrors: time.length ? fast.length : null,
    });
  }
  return out;
}

