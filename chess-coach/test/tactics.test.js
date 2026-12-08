import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from 'chess.js';
import { see, hangingPieces, forkTargets, playLine, lineToSan, formatLine, materialWords } from '../lib/tactics.js';

test('SEE: an undefended piece is won outright', () => {
  // Black knight on e5 undefended, attacked by the f3 knight.
  const c = new Chess('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1');
  assert.equal(see(c, 'e5'), 3);
});

test('SEE: a defended pawn attacked by a knight is not worth taking', () => {
  const c = new Chess('4k3/8/3p4/4p3/8/5N2/8/4K3 w - - 0 1');
  assert.equal(see(c, 'e5'), 0);
});

test('SEE: respects pins (pinned attacker cannot capture)', () => {
  // White knight on d4 is pinned to the king by the a7 bishop... use rook pin on the e-file.
  const c = new Chess('4r1k1/8/8/3n4/8/4N3/8/4K3 w - - 0 1');
  // Ne3 is pinned by the e8 rook; it cannot take on d5.
  assert.equal(see(c, 'd5'), 0);
});

test('hanging pieces of the side not to move', () => {
  const list = hangingPieces('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1', 'b');
  assert.equal(list.length, 1);
  assert.equal(list[0].square, 'e5');
  assert.equal(list[0].defended, false);
  assert.deepEqual(hangingPieces('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1', 'w'), []);
});

test('fork: knight attacking king and rook', () => {
  // White knight on c7 checks the e8 king and hits the a8 rook.
  const targets = forkTargets('r3k3/2N5/8/8/8/8/8/4K3 b - - 0 1', 'c7', 'w');
  assert.deepEqual(targets.map((t) => t.square).sort(), ['a8', 'e8']);
  assert.deepEqual(forkTargets('4k3/2N5/8/8/8/8/8/4K3 b - - 0 1', 'c7', 'w'), []);
});

test('playLine measures material after the exchanges settle', () => {
  // White wins the undefended knight.
  const r = playLine('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1', ['f3e5', 'e8e7', 'e1e2']);
  assert.equal(r.gain, 3);
  // An even trade: Bxc6 bxc6 (no gain).
  const t = playLine('r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4', ['b5c6', 'd7c6', 'e1g1', 'f7f6']);
  assert.equal(t.gain, 0);
  // Illegal moves stop the line instead of throwing.
  assert.equal(playLine('4k3/8/8/8/8/8/8/4K3 w - - 0 1', ['a1a2']).gain, 0);
});

test('SAN conversion and formatting with move numbers', () => {
  const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  const sans = lineToSan(fen, ['e7e5', 'g1f3', 'b8c6']);
  assert.deepEqual(sans, ['e5', 'Nf3', 'Nc6']);
  assert.equal(formatLine(fen, sans), '1...e5 2.Nf3 Nc6');
  assert.equal(materialWords(3), 'a piece');
  assert.equal(materialWords(1), 'a pawn');
});

test('standing threats: what the opponent could take if it were their move', async () => {
  const { standingThreats } = await import('../lib/tactics.js');
  // White to move; Black's knight on e5 is attacked by the f3 knight and undefended.
  const t = standingThreats('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1', 'b');
  assert.equal(t.get('e5').gain, 3);
  // The knights attack each other, so White's f3 knight is also en prise if Black could move.
  assert.deepEqual([...standingThreats('4k3/8/8/4n3/8/5N2/8/4K3 w - - 0 1', 'w').keys()], ['f3']);
  assert.equal(standingThreats('4k3/8/8/8/8/5N2/8/4K3 w - - 0 1', 'w').size, 0);
});
