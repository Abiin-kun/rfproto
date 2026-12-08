// End-to-end checks of the review pipeline with the real engine (fast preset).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UciEngine } from '../lib/engine.js';
import { loadBook } from '../lib/openings.js';
import { parseGame, analysePositions, buildReview, PRESETS } from '../lib/review.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
loadBook(path.join(ROOT, 'data', 'openings'), mkdtempSync(path.join(os.tmpdir(), 'cc-book-')));
// One thread keeps Stockfish's fixed-depth search deterministic.
const engine = new UciEngine({ name: 'test', threads: 1, hash: 64 });
after(() => engine.kill());

async function review(pgn, myColor = null) {
  const game = parseGame(pgn);
  const preset = { ...PRESETS.fast, key: 'fast' };
  const positions = await analysePositions({ game, engine, preset });
  return buildReview({ game, positions, preset, meta: { id: 'test', myColor } });
}
const byPly = (r, ply) => r.moves[ply - 1];

test('scholar\'s mate: book moves, the blunder that allows mate, and the mate', { timeout: 120000 }, async () => {
  const r = await review('1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0', 'b');
  assert.equal(byPly(r, 1).classification, 'book');
  assert.equal(byPly(r, 6).classification, 'blunder');
  assert.ok(byPly(r, 6).tags.includes('allowsMate'));
  assert.match(byPly(r, 6).explanation, /checkmate in 1: 4\.Qxf7#/);
  assert.equal(byPly(r, 7).classification, 'best');
  assert.equal(byPly(r, 7).explanation, 'Checkmate!');
  assert.deepEqual(r.positions.at(-1).eval, { type: 'mate', value: 0, winner: 'w' });
  assert.ok(r.accuracy.b < r.accuracy.w);
  assert.ok(r.opening && r.opening.eco.startsWith('C'));
  assert.equal(r.counts.b.blunder, 1);
  assert.equal(r.takeaways.length, 1);
  assert.equal(r.takeaways[0].lessons[0].tag, 'allowsMate');
});

test('Legal\'s mate: the queen sacrifice Nxe5 is brilliant', { timeout: 120000 }, async () => {
  const r = await review('1. e4 e5 2. Nf3 d6 3. Bc4 Bg4 4. Nc3 g6 5. Nxe5 Bxd1 6. Bxf7+ Ke7 7. Nd5# 1-0');
  assert.equal(byPly(r, 9).san, 'Nxe5');
  assert.equal(byPly(r, 9).classification, 'brilliant', byPly(r, 9).explanation);
  assert.match(byPly(r, 9).explanation, /queen on d1/);
  assert.ok(['blunder', 'mistake'].includes(byPly(r, 10).classification));
  assert.equal(byPly(r, 13).explanation, 'Checkmate!');
});

test('Blackburne trap: material-losing blunder is explained with the winning line', { timeout: 120000 }, async () => {
  const r = await review('[White "A"]\n[Black "B"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 Qg5 5. Nxf7 Qxg2 6. Rf1 Qxe4+ 7. Be2 Nf3# 0-1', 'w');
  const nxf7 = byPly(r, 9);
  assert.equal(nxf7.classification, 'blunder');
  assert.ok(nxf7.tags.includes('losesMaterial') || nxf7.tags.includes('hangsPiece'), nxf7.tags.join());
  assert.match(nxf7.explanation, /5\.\.\.Qxg2/);
  // It also says what should have been played instead.
  assert.match(nxf7.explanation, /The best move was|for the taking|You missed/);
  // 5...Qxg2 takes a pawn while the h8 rook was already attacked: not a sacrifice.
  assert.notEqual(byPly(r, 10).classification, 'brilliant');
  assert.equal(byPly(r, 14).explanation, 'Checkmate!');
  assert.equal(r.date, null);
});

test('missed mate is pointed out even when the move is still winning', { timeout: 120000 }, async () => {
  const r = await review('[SetUp "1"]\n[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n\n1. Rd7 h6 2. Rd8+ Kh7 *');
  const m = byPly(r, 1);
  assert.notEqual(m.classification, 'best');
  assert.match(m.explanation, /checkmate in one: 1\.Rd8#/i);
  assert.ok(m.classification === 'excellent' || m.classification === 'good' || m.tags.includes('missedMate'), m.classification);
  assert.equal(r.initialFen, '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1');
});

test('games starting with Black to move, forced moves and promotion', { timeout: 120000 }, async () => {
  // Black to move first with a single legal move, then a promotion that mates.
  const r = await review('[SetUp "1"]\n[FEN "7k/P7/6K1/8/8/8/8/8 b - - 0 1"]\n\n1... Kg8 2. a8=Q# 1-0');
  assert.equal(byPly(r, 1).color, 'b');
  assert.equal(byPly(r, 1).moveNumber, 1);
  assert.equal(byPly(r, 1).classification, 'forced');
  assert.equal(byPly(r, 2).san, 'a8=Q#');
  assert.equal(byPly(r, 2).uci, 'a7a8q');
  assert.equal(byPly(r, 2).classification, 'best');
  assert.equal(r.counts.b.forced, 1);
});

test('stalemate ends with a drawn evaluation', { timeout: 120000 }, async () => {
  const r = await review('[SetUp "1"]\n[FEN "7k/8/6K1/5Q2/8/8/8/8 w - - 0 1"]\n\n1. Qf7 1/2-1/2');
  assert.deepEqual(r.positions.at(-1).eval, { type: 'cp', value: 0 });
  assert.equal(byPly(r, 1).classification, 'blunder');
});

test('bad PGN gives a readable error', () => {
  assert.throws(() => parseGame('1. e4 e5 2. Ke3 Ke6 3. Qh5 Zz9'), /Could not read this PGN/);
  assert.throws(() => parseGame('[Event "x"]\n\n*'), /no moves/);
});
