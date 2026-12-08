#!/usr/bin/env node
// Chess Coach: a local web app for reviewing your chess.com games with Stockfish on your own PC.
// Start with `npm start`, then open the printed address in your browser.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { UciEngine, defaultThreads, engineCommands } from './lib/engine.js';
import { loadBook } from './lib/openings.js';
import { parseGame, analysePositions, buildReview, PRESETS } from './lib/review.js';
import { Store } from './lib/store.js';
import { listMonths, listGames, validUsername } from './lib/chesscom.js';
import { ollamaStatus, movePrompt, gamePrompt, streamChat } from './lib/coach.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.CHESS_COACH_DATA || path.join(ROOT, 'data', 'user');
const PORT = +(process.env.PORT || 3737);
const HOST = process.env.HOST || '127.0.0.1';
const HASH = +(process.env.ENGINE_HASH || 256);

const store = new Store(DATA);
loadBook(path.join(ROOT, 'data', 'openings'), DATA);

const reviewEngine = new UciEngine({ name: 'review', threads: +(process.env.ENGINE_THREADS || defaultThreads(1)), hash: HASH });
const liveEngine = new UciEngine({ name: 'live', threads: +(process.env.LIVE_THREADS || Math.max(1, Math.ceil(defaultThreads(1) / 2))), hash: 64 });
let liveAbort = null;
let reviewBusy = null; // { id, done, total }

// ---------- helpers ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
};

const STATIC_ROOTS = {
  '/vendor/chessground/': path.join(ROOT, 'node_modules', 'chessground', 'dist'),
  '/vendor/chessground-assets/': path.join(ROOT, 'node_modules', 'chessground', 'assets'),
  '/vendor/chess.js/': path.join(ROOT, 'node_modules', 'chess.js', 'dist', 'esm'),
  '/': path.join(ROOT, 'public'),
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendError(res, err) {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, status, { error: err.message || 'Something went wrong' });
}

async function readBody(req, limit = 2_000_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function serveStatic(req, res, pathname) {
  for (const [prefix, dir] of Object.entries(STATIC_ROOTS)) {
    if (!pathname.startsWith(prefix)) continue;
    let rel = decodeURIComponent(pathname.slice(prefix.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep)) break;
    if (!existsSync(file) || !statSync(file).isFile()) break;
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': prefix === '/' ? 'no-cache' : 'max-age=86400',
    });
    createReadStream(file).pipe(res);
    return true;
  }
  return false;
}

function presetFor(key) {
  const k = PRESETS[key] ? key : 'standard';
  return { ...PRESETS[k], key: k };
}

function pgnId(pgn) {
  return 'pgn-' + createHash('sha1').update(pgn.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

// ---------- API ----------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const parts = p.split('/').filter(Boolean); // ['api', ...]

  if (p === '/api/status' && req.method === 'GET') {
    const cmds = engineCommands();
    const settings = store.getSettings();
    const ollama = await ollamaStatus();
    return sendJson(res, 200, {
      engine: reviewEngine.info().name ? reviewEngine.info() : { name: null, kind: cmds[0]?.kind || null },
      engineCandidates: cmds.map((c) => ({ kind: c.kind, command: c.kind === 'native' ? c.command : 'stockfish.js (npm)' })),
      ollama: { ...ollama, model: settings.ollamaModel && ollama.models.includes(settings.ollamaModel) ? settings.ollamaModel : ollama.models[0] || null },
      presets: PRESETS,
      settings,
      busy: reviewBusy,
    });
  }

  if (p === '/api/settings' && req.method === 'POST') {
    const body = await readBody(req);
    const patch = {};
    if (typeof body.username === 'string') patch.username = body.username.trim();
    if (typeof body.preset === 'string' && PRESETS[body.preset]) patch.preset = body.preset;
    if (typeof body.ollamaModel === 'string') patch.ollamaModel = body.ollamaModel;
    if (typeof body.showLiveEngine === 'boolean') patch.showLiveEngine = body.showLiveEngine;
    return sendJson(res, 200, store.saveSettings(patch));
  }

  // chess.com import
  if (parts[1] === 'chesscom' && req.method === 'GET') {
    const user = parts[2];
    if (!validUsername(user)) throw Object.assign(new Error('Enter a valid chess.com username.'), { status: 400 });
    if (parts.length === 4 && parts[3] === 'months') return sendJson(res, 200, await listMonths(user));
    if (parts.length === 5 && /^\d{4}$/.test(parts[3]) && /^\d{2}$/.test(parts[4])) {
      const games = await listGames(user, parts[3], parts[4], path.join(DATA, 'cache', 'chesscom'));
      const reviewed = new Map(store.index.map((x) => [x.id, x]));
      return sendJson(res, 200, games.map((g) => ({ ...g, reviewed: reviewed.has(g.id) ? reviewed.get(g.id).accuracy : null })));
    }
  }

  if (p === '/api/review' && req.method === 'POST') return handleReview(req, res);

  if (p === '/api/reviews' && req.method === 'GET') return sendJson(res, 200, store.index);
  if (parts[1] === 'reviews' && parts[2]) {
    const id = parts[2];
    if (!Store.validId(id)) throw Object.assign(new Error('Bad id'), { status: 400 });
    if (req.method === 'GET') {
      const r = store.getReview(id);
      return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: 'Review not found' });
    }
    if (req.method === 'DELETE') return sendJson(res, 200, { ok: store.deleteReview(id) });
    if (req.method === 'POST' && parts[3] === 'color') {
      const body = await readBody(req);
      const r = store.setMyColor(id, body.color);
      return r ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Review not found' });
    }
  }

  if (p === '/api/analyze' && req.method === 'POST') return handleLive(req, res);

  if (p === '/api/puzzles' && req.method === 'GET') return sendJson(res, 200, store.puzzles());
  if (parts[1] === 'puzzles' && parts[3] === 'result' && req.method === 'POST') {
    const id = decodeURIComponent(parts[2]);
    if (!/^[A-Za-z0-9_-]{1,80}:\d{1,4}$/.test(id)) throw Object.assign(new Error('Bad id'), { status: 400 });
    const body = await readBody(req);
    return sendJson(res, 200, store.recordAttempt(id, !!body.solved));
  }

  if (p === '/api/coach' && req.method === 'POST') {
    const body = await readBody(req);
    const review = store.getReview(body.reviewId);
    if (!review) throw Object.assign(new Error('Review not found'), { status: 404 });
    const status = await ollamaStatus();
    if (!status.available) throw Object.assign(new Error('Ollama is not running. Install it from ollama.com and pull a model, e.g. "ollama pull llama3.1".'), { status: 503 });
    const settings = store.getSettings();
    const model = status.models.includes(settings.ollamaModel) ? settings.ollamaModel : status.models[0];
    if (!model) throw Object.assign(new Error('Ollama has no models yet. Run e.g. "ollama pull llama3.1".'), { status: 503 });
    const prompt = body.ply ? movePrompt(review, +body.ply) : gamePrompt(review);
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    return streamChat({ model, prompt, res, signal: ac.signal });
  }

  throw Object.assign(new Error('Not found'), { status: 404 });
}

async function handleReview(req, res) {
  const body = await readBody(req);
  if (typeof body.pgn !== 'string' || !body.pgn.trim()) throw Object.assign(new Error('Paste a PGN or pick a game.'), { status: 400 });
  let game;
  try {
    game = parseGame(body.pgn);
  } catch (err) {
    throw Object.assign(err, { status: 400 });
  }
  const meta = body.meta || {};
  const id = Store.validId(meta.id) ? meta.id : pgnId(body.pgn);
  const preset = presetFor(body.preset || store.getSettings().preset);

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
  const send = (obj) => res.write(JSON.stringify(obj) + '\n');
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });

  const total = game.history.length + 1;
  send({ type: 'start', id, total });
  reviewBusy = { id, done: 0, total };
  try {
    const positions = await analysePositions({
      game,
      engine: reviewEngine,
      preset,
      signal: ac.signal,
      onProgress: (done) => {
        reviewBusy = { id, done, total };
        send({ type: 'progress', done, total });
      },
    });
    let myColor = meta.myColor === 'w' || meta.myColor === 'b' ? meta.myColor : null;
    const username = (store.getSettings().username || '').toLowerCase();
    if (!myColor && username) {
      if ((game.headers.White || '').toLowerCase() === username) myColor = 'w';
      else if ((game.headers.Black || '').toLowerCase() === username) myColor = 'b';
    }
    const review = buildReview({
      game,
      positions,
      preset,
      meta: {
        id,
        source: meta.source === 'chesscom' ? 'chesscom' : 'pgn',
        url: typeof meta.url === 'string' ? meta.url : null,
        myColor,
        timeClass: typeof meta.timeClass === 'string' ? meta.timeClass : null,
        chesscomAccuracy: meta.chesscomAccuracy && typeof meta.chesscomAccuracy === 'object' ? meta.chesscomAccuracy : null,
        engine: reviewEngine.info().name,
      },
    });
    if (Number.isFinite(meta.endTime)) review.endTime = meta.endTime;
    store.saveReview(review);
    send({ type: 'done', id });
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(err);
      send({ type: 'error', message: err.message });
    }
  } finally {
    reviewBusy = null;
    res.end();
  }
}

async function handleLive(req, res) {
  const body = await readBody(req);
  if (typeof body.fen !== 'string' || body.fen.length > 120) throw Object.assign(new Error('Bad FEN'), { status: 400 });
  const moves = Array.isArray(body.moves) ? body.moves.filter((m) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m)).slice(0, 600) : [];
  const depth = Math.max(1, Math.min(30, +body.depth || 18));
  const multipv = Math.max(1, Math.min(5, +body.multipv || 3));
  const movetime = Math.max(200, Math.min(30000, +body.movetime || 6000));
  if (liveAbort) liveAbort.abort();
  const ac = new AbortController();
  liveAbort = ac;
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  try {
    const result = await liveEngine.analyze({ fen: body.fen, moves, depth, multipv, movetime, signal: ac.signal });
    sendJson(res, 200, result);
  } catch (err) {
    if (err.name === 'AbortError') {
      if (!res.writableEnded && !res.destroyed) sendJson(res, 409, { error: 'superseded' });
    } else {
      throw err;
    }
  } finally {
    if (liveAbort === ac) liveAbort = null;
  }
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // Only answer requests addressed to this machine (blocks DNS-rebinding from web pages).
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (HOST === '127.0.0.1' && !['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      // Changes must come from this app's own pages: other websites cannot send JSON here
      // without a CORS preflight, which this server never approves.
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        const sameOrigin = !origin || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
        const json = (req.headers['content-type'] || '').startsWith('application/json');
        if (!sameOrigin || (req.method === 'POST' && !json)) {
          sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
      }
      await handleApi(req, res, url);
      return;
    }
    if (req.method === 'GET' && serveStatic(req, res, url.pathname)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  } catch (err) {
    sendError(res, err);
  }
});

server.listen(PORT, HOST, () => {
  const cmds = engineCommands();
  const engineText = cmds[0]?.kind === 'native' ? `native Stockfish (${cmds[0].command})` : 'Stockfish 19 (WASM, from npm)';
  console.log(`\n  ♞ Chess Coach is running: http://localhost:${PORT}\n`);
  console.log(`  Engine: ${engineText}, ${reviewEngine.threads} threads`);
  console.log(`  Data:   ${DATA}\n`);
  if (process.argv.includes('--open')) openBrowser(`http://localhost:${PORT}`);
  // Warm up the engines so the first review starts immediately.
  reviewEngine.ensureStarted().catch((err) => console.error('Engine failed to start:', err.message));
  liveEngine.ensureStarted().catch(() => {});
});

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // No browser available: the address is printed above.
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is in use. Start with PORT=4000 npm start`);
  else console.error(err);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    reviewEngine.kill();
    liveEngine.kill();
    process.exit(0);
  });
}
