// A small UCI client for Stockfish. It runs a native Stockfish binary when one is installed,
// otherwise the Stockfish 19 WASM build from the `stockfish` npm package under Node.js.
// Either way the engine runs on this computer.

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

function isExecutable(file) {
  try {
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds a native Stockfish binary: $STOCKFISH_PATH, then $PATH, then common install folders. */
export function findNativeStockfish() {
  if (process.env.STOCKFISH_PATH) {
    return isExecutable(process.env.STOCKFISH_PATH) ? process.env.STOCKFISH_PATH : null;
  }
  const names = process.platform === 'win32'
    ? ['stockfish.exe', 'stockfish-windows-x86-64-avx2.exe', 'stockfish-windows-x86-64.exe']
    : ['stockfish'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push('/usr/games', '/usr/local/bin', '/opt/homebrew/bin', '/snap/bin', path.join(os.homedir(), 'bin'));
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (existsSync(file) && isExecutable(file)) return file;
    }
  }
  return null;
}

/** The command to start an engine, preferring native Stockfish. */
export function engineCommands() {
  const list = [];
  const native = process.env.ENGINE === 'wasm' ? null : findNativeStockfish();
  if (native) list.push({ kind: 'native', command: native, args: [] });
  try {
    const findEngine = require('stockfish').findEngine;
    list.push({ kind: 'wasm', command: process.execPath, args: [findEngine('full')] });
    list.push({ kind: 'wasm-lite', command: process.execPath, args: [findEngine('lite-single')] });
  } catch {
    // The npm package is missing; only a native engine can be used.
  }
  return list;
}

function parseInfo(line) {
  const t = line.split(/\s+/);
  const info = {};
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': info.depth = +t[++i]; break;
      case 'seldepth': info.seldepth = +t[++i]; break;
      case 'multipv': info.multipv = +t[++i]; break;
      case 'nodes': info.nodes = +t[++i]; break;
      case 'nps': info.nps = +t[++i]; break;
      case 'time': info.time = +t[++i]; break;
      case 'score': {
        const type = t[++i];
        const value = +t[++i];
        if (type === 'cp' || type === 'mate') info.score = { type, value };
        if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') { info.bound = true; i++; }
        break;
      }
      case 'pv': info.pv = t.slice(i + 1); i = t.length; break;
      case 'string': i = t.length; break;
      default: break;
    }
  }
  return info;
}

export class UciEngine {
  constructor({ name, threads, hash }) {
    this.name = name;
    this.threads = threads;
    this.hash = hash;
    this.proc = null;
    this.ready = null;
    this.idName = null;
    this.kind = null;
    this.queue = Promise.resolve();
    this.current = null;
    this.multipv = 1;
    this.listeners = new Set();
    this.buffer = '';
  }

  send(cmd) {
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(cmd + '\n');
  }

  waitFor(predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(fn);
        reject(new Error(`${this.name} engine did not answer in time`));
      }, timeoutMs);
      const fn = (line) => {
        if (predicate(line)) {
          clearTimeout(timer);
          this.listeners.delete(fn);
          resolve(line);
        }
      };
      fn.reject = (err) => { clearTimeout(timer); reject(err); };
      this.listeners.add(fn);
    });
  }

  async startWith(cmd) {
    const proc = spawn(cmd.command, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    this.kind = cmd.kind;
    this.buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) for (const fn of [...this.listeners]) fn(line);
      }
    });
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    const onGone = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = null;
      const err = new Error(`${this.name} engine stopped`);
      for (const fn of [...this.listeners]) if (fn.reject) fn.reject(err);
      this.listeners.clear();
    };
    proc.on('exit', onGone);
    proc.on('error', onGone);

    const idPromise = this.waitFor((l) => l === 'uciok', 60000);
    const nameListener = (l) => { if (l.startsWith('id name ')) this.idName = l.slice(8); };
    this.listeners.add(nameListener);
    this.send('uci');
    try {
      await idPromise;
    } finally {
      this.listeners.delete(nameListener);
    }
    this.send(`setoption name Threads value ${this.threads}`);
    this.send(`setoption name Hash value ${this.hash}`);
    this.send('setoption name MultiPV value 1');
    this.multipv = 1;
    await this.isReady();
  }

  async isReady() {
    const p = this.waitFor((l) => l === 'readyok', 60000);
    this.send('isready');
    await p;
  }

  /** Starts the engine on first use, trying each candidate command in turn. */
  ensureStarted() {
    if (this.proc && this.ready) return this.ready;
    const p = (async () => {
      let lastErr;
      for (const cmd of engineCommands()) {
        try {
          await this.startWith(cmd);
          this.ready = p;
          return;
        } catch (err) {
          lastErr = err;
          this.killProcess();
        }
      }
      throw lastErr || new Error('No chess engine found. Install Stockfish or run "npm install".');
    })();
    this.ready = p;
    p.catch(() => { if (this.ready === p) this.ready = null; });
    return p;
  }

  killProcess() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    try { p.stdin.end('quit\n'); } catch { /* already closed */ }
    setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 500).unref();
  }

  kill() {
    this.killProcess();
    this.ready = null;
  }

  /** Clears the hash table between games. */
  newGame() {
    return this.enqueue(async () => {
      await this.ensureStarted();
      this.send('ucinewgame');
      await this.isReady();
    });
  }

  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Analyses one position. `moves` (UCI) are played from `fen` so the engine sees repetitions.
   * Resolves with { bestmove, lines: [{ multipv, depth, score, pv }] }, scores from the side to move.
   * If `signal` aborts, the search stops and the promise rejects with an AbortError.
   */
  analyze({ fen, moves = [], depth = 16, multipv = 1, movetime, signal, onInfo }) {
    return this.enqueue(async () => {
      if (signal?.aborted) throw abortError();
      await this.ensureStarted();
      if (signal?.aborted) throw abortError();
      if (multipv !== this.multipv) {
        this.send(`setoption name MultiPV value ${multipv}`);
        this.multipv = multipv;
      }
      const pos = fen ? `position fen ${fen}` : 'position startpos';
      this.send(moves.length ? `${pos} moves ${moves.join(' ')}` : pos);

      const lines = new Map();
      let aborted = false;
      const done = new Promise((resolve, reject) => {
        const fn = (line) => {
          if (line.startsWith('info ') && line.includes(' pv ')) {
            const info = parseInfo(line);
            if (!info.score || info.bound || !info.pv?.length) return;
            const k = info.multipv || 1;
            lines.set(k, { multipv: k, depth: info.depth, score: info.score, pv: info.pv, nodes: info.nodes, nps: info.nps });
            if (onInfo) onInfo([...lines.values()].sort((a, b) => a.multipv - b.multipv));
          } else if (line.startsWith('bestmove')) {
            this.listeners.delete(fn);
            resolve(line.split(/\s+/)[1]);
          }
        };
        fn.reject = reject;
        this.listeners.add(fn);
      });
      const onAbort = () => { aborted = true; this.send('stop'); };
      signal?.addEventListener('abort', onAbort, { once: true });
      let go = `go depth ${depth}`;
      if (movetime) go += ` movetime ${movetime}`;
      this.send(go);
      try {
        const bestmove = await done;
        if (aborted) throw abortError();
        return {
          bestmove: bestmove === '(none)' ? null : bestmove,
          lines: [...lines.values()].sort((a, b) => a.multipv - b.multipv),
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
  }

  info() {
    return { name: this.idName, kind: this.kind, threads: this.threads, hash: this.hash, running: !!this.proc };
  }
}

function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

export function defaultThreads(share = 1) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.floor((cpus - 1) * share) || 1);
}
