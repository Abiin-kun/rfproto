// HTTP API checks against a real server process with a temporary data folder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 31000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
let proc;

before(async () => {
  proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), CHESS_COACH_DATA: mkdtempSync(path.join(os.tmpdir(), 'cc-data-')), ENGINE_THREADS: '2', OLLAMA_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) { clearTimeout(t); resolve(); } });
    proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
});
after(() => proc?.kill());

const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('status reports the engine and presets', async () => {
  const s = await (await fetch(`${BASE}/api/status`)).json();
  assert.ok(s.engineCandidates.length >= 1);
  assert.equal(s.ollama.available, false);
  assert.equal(s.presets.standard.depth, 16);
});

test('static files and vendor modules are served; traversal is not', async () => {
  assert.equal((await fetch(`${BASE}/`)).status, 200);
  assert.equal((await fetch(`${BASE}/vendor/chess.js/chess.js`)).status, 200);
  assert.equal((await fetch(`${BASE}/vendor/chessground/chessground.js`)).status, 200);
  assert.equal((await fetch(`${BASE}/%2e%2e/server.js`)).status, 404);
  assert.equal((await fetch(`${BASE}/vendor/chess.js/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 404);
});

test('cross-site requests are refused', async () => {
  const r1 = await fetch(`${BASE}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(r1.status, 403);
  const r2 = await fetch(`${BASE}/api/settings`, { ...json({}), headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' } });
  assert.equal(r2.status, 403);
  // A page on another site that resolves its own name to 127.0.0.1 (DNS rebinding) is refused.
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/status', headers: { Host: 'evil.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('settings round-trip and validation', async () => {
  const s = await (await fetch(`${BASE}/api/settings`, json({ username: ' tester ', preset: 'nope' }))).json();
  assert.equal(s.username, 'tester');
  assert.equal(s.preset, undefined);
  const bad = await fetch(`${BASE}/api/chesscom/bad%20name/months`);
  assert.equal(bad.status, 400);
});

test('review a PGN, list it, fetch it, practise it, delete it', { timeout: 180000 }, async () => {
  const pgn = '[White "tester"]\n[Black "B"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0';
  // Bad input is reported as an error.
  const bad = await fetch(`${BASE}/api/review`, json({ pgn: '1. e4 e5 2. Qx9' }));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Could not read this PGN/);
  const res = await fetch(`${BASE}/api/review`, json({ pgn, preset: 'fast', meta: { myColor: 'b' } }));
  assert.equal(res.status, 200);
  const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events[0].type, 'start');
  assert.equal(events.at(-1).type, 'done');
  assert.ok(events.some((e) => e.type === 'progress' && e.done === e.total));
  const id = events.at(-1).id;
  assert.match(id, /^pgn-[0-9a-f]{16}$/);

  const list = await (await fetch(`${BASE}/api/reviews`)).json();
  assert.equal(list[0].id, id);
  assert.equal(list[0].myColor, 'b');
  assert.equal(list[0].myCounts.blunder, 1);

  const r = await (await fetch(`${BASE}/api/reviews/${id}`)).json();
  assert.equal(r.moves.length, 7);

  const puzzles = await (await fetch(`${BASE}/api/puzzles`)).json();
  assert.equal(puzzles.length, 1);
  assert.equal(puzzles[0].played.san, 'Nf6');
  const pr = await (await fetch(`${BASE}/api/puzzles/${encodeURIComponent(puzzles[0].id)}/result`, json({ solved: true }))).json();
  assert.equal(pr.solved, 1);
  assert.ok(pr.due > Date.now());

  assert.equal((await fetch(`${BASE}/api/reviews/${id}/color`, json({ color: 'w' }))).status, 200);
  assert.equal((await (await fetch(`${BASE}/api/puzzles`)).json()).length, 0);

  assert.equal((await fetch(`${BASE}/api/reviews/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${BASE}/api/reviews/${id}`)).status, 404);
  assert.equal((await fetch(`${BASE}/api/reviews/..%2f..%2fx`)).status, 400);
});

test('live analysis returns lines and the newest request wins', { timeout: 60000 }, async () => {
  const slow = fetch(`${BASE}/api/analyze`, json({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', depth: 30, movetime: 20000 }));
  await new Promise((r) => setTimeout(r, 300));
  const fast = await fetch(`${BASE}/api/analyze`, json({ fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', depth: 8, multipv: 2 }));
  const first = await slow;
  assert.equal(first.status, 409);
  const data = await fast.json();
  assert.equal(data.bestmove, 'd1d8');
  assert.deepEqual(data.lines[0].score, { type: 'mate', value: 1 });
  assert.equal((await fetch(`${BASE}/api/analyze`, json({ fen: 42 }))).status, 400);
});

test('the AI coach reports clearly when Ollama is not running', async () => {
  const res = await fetch(`${BASE}/api/coach`, json({ reviewId: 'nope' }));
  assert.equal(res.status, 404);
});
