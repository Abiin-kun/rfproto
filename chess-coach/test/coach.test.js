// The AI coach against a stand-in Ollama server: models are listed, answers are streamed,
// and <think> sections from reasoning models are hidden.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 33000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
let ollama;
let proc;
let lastPrompt = null;

before(async () => {
  ollama = http.createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'tiny:latest' }, { name: 'nomic-embed-text' }] }));
      return;
    }
    if (req.url === '/api/chat') {
      let body = '';
      for await (const c of req) body += c;
      lastPrompt = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for (const part of ['<think>secret', ' reasoning</think>Nf6 lets ', 'White mate ', 'on f7.']) {
        res.write(JSON.stringify({ message: { content: part }, done: false }) + '\n');
      }
      res.end(JSON.stringify({ done: true }) + '\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), CHESS_COACH_DATA: mkdtempSync(path.join(os.tmpdir(), 'cc-data-')), ENGINE_THREADS: '2', OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => { if (String(d).includes('running')) resolve(); });
    proc.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
});
after(() => { proc?.kill(); ollama?.close(); });

const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('coach explains a move using engine facts and streams plain text', { timeout: 120000 }, async () => {
  const status = await (await fetch(`${BASE}/api/status`)).json();
  assert.equal(status.ollama.available, true);
  assert.equal(status.ollama.model, 'tiny:latest');
  assert.deepEqual(status.ollama.models, ['tiny:latest']);

  const res = await fetch(`${BASE}/api/review`, json({ pgn: '1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0', preset: 'fast', meta: { myColor: 'b' } }));
  const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  const id = events.at(-1).id;

  const text = await (await fetch(`${BASE}/api/coach`, json({ reviewId: id, ply: 6 }))).text();
  assert.equal(text, 'Nf6 lets White mate on f7.');
  assert.equal(lastPrompt.model, 'tiny:latest');
  const user = lastPrompt.messages.find((m) => m.role === 'user').content;
  assert.match(user, /Move played: 3\.\.\.Nf6 — classified as Blunder/);
  assert.match(user, /Qxf7#/);
  assert.match(lastPrompt.messages[0].content, /Never invent moves/);

  const summary = await (await fetch(`${BASE}/api/coach`, json({ reviewId: id }))).text();
  assert.equal(summary, 'Nf6 lets White mate on f7.');
  assert.match(lastPrompt.messages[1].content, /game summary/);
});
