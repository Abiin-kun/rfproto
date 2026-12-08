import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  winPctFromCp, whiteWinPct, winPctFor, moveAccuracy, gameAccuracy, formatEval, formatEvalFor,
} from '../public/js/shared/scoring.js';

test('win percentage is 50 at equality, symmetric and clamped', () => {
  assert.equal(winPctFromCp(0), 50);
  assert.ok(Math.abs(winPctFromCp(300) + winPctFromCp(-300) - 100) < 1e-9);
  assert.equal(winPctFromCp(5000), winPctFromCp(1000));
  assert.ok(winPctFromCp(100) > 58 && winPctFromCp(100) < 60);
});

test('mate scores map to certain wins and losses', () => {
  assert.equal(whiteWinPct({ type: 'mate', value: 3 }), 100);
  assert.equal(whiteWinPct({ type: 'mate', value: -1 }), 0);
  assert.equal(whiteWinPct({ type: 'mate', value: 0, winner: 'b' }), 0);
  assert.equal(winPctFor({ type: 'mate', value: 0, winner: 'b' }, 'b'), 100);
  assert.equal(winPctFor({ type: 'cp', value: 0 }, 'b'), 50);
});

test('move accuracy is ~100 with no loss and falls with the loss', () => {
  assert.equal(moveAccuracy(0), 100);
  assert.ok(moveAccuracy(10) < 70 && moveAccuracy(10) > 60);
  assert.ok(moveAccuracy(50) < 15);
  assert.equal(moveAccuracy(-5), 100);
  assert.ok(moveAccuracy(100) >= 0);
});

test('game accuracy is per colour and perfect play gives ~100', () => {
  const wp = [50, 50, 50, 50, 50];
  const acc = gameAccuracy(wp, 'w', [100, 100, 100, 100]);
  assert.equal(acc.w, 100);
  assert.equal(acc.b, 100);
  const mixed = gameAccuracy([50, 52, 20, 22, 21], 'w', [100, 30, 100, 100]);
  assert.ok(mixed.b < mixed.w);
  assert.deepEqual(gameAccuracy([50], 'w', []), { w: null, b: null });
  // Black moving first: the first move belongs to Black.
  const bf = gameAccuracy([50, 50, 50], 'b', [40, 100]);
  assert.ok(bf.b < bf.w);
});

test('evaluation text', () => {
  assert.equal(formatEval({ type: 'cp', value: 125 }), '+1.25');
  assert.equal(formatEval({ type: 'cp', value: -40 }), '−0.40');
  assert.equal(formatEval({ type: 'cp', value: 0 }), '0.00');
  assert.equal(formatEval({ type: 'mate', value: 3 }), 'M3');
  assert.equal(formatEval({ type: 'mate', value: -2 }), '−M2');
  assert.equal(formatEval({ type: 'mate', value: 0, winner: 'w' }), '1-0');
  assert.equal(formatEvalFor({ type: 'cp', value: 150 }, 'b'), '−1.50');
  assert.equal(formatEvalFor({ type: 'mate', value: -2 }, 'b'), 'M2');
});
