// Everything the app keeps lives in data/user/ as plain JSON files:
// reviews/<id>.json, index.json (one summary per review), progress.json (practice results)
// and settings.json.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync, renameSync } from 'node:fs';
import path from 'node:path';
import { BAD_CLASSES } from '../public/js/shared/scoring.js';

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.reviewsDir = path.join(dir, 'reviews');
    mkdirSync(this.reviewsDir, { recursive: true });
    this.indexFile = path.join(dir, 'index.json');
    this.index = this.readJson(this.indexFile, null);
    if (!Array.isArray(this.index)) this.rebuildIndex();
  }

  readJson(file, fallback) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  writeJson(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  }

  static validId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
  }

  rebuildIndex() {
    this.index = [];
    for (const f of readdirSync(this.reviewsDir).filter((x) => x.endsWith('.json'))) {
      const r = this.readJson(path.join(this.reviewsDir, f), null);
      if (r?.id) this.index.push(summarize(r));
    }
    this.sortIndex();
    this.writeJson(this.indexFile, this.index);
  }

  sortIndex() {
    this.index.sort((a, b) => (b.endTime || 0) - (a.endTime || 0) || String(b.reviewedAt).localeCompare(String(a.reviewedAt)));
  }

  saveReview(review) {
    this.writeJson(path.join(this.reviewsDir, `${review.id}.json`), review);
    this.index = this.index.filter((x) => x.id !== review.id);
    this.index.push(summarize(review));
    this.sortIndex();
    this.writeJson(this.indexFile, this.index);
  }

  getReview(id) {
    if (!Store.validId(id)) return null;
    const file = path.join(this.reviewsDir, `${id}.json`);
    return existsSync(file) ? this.readJson(file, null) : null;
  }

  deleteReview(id) {
    if (!Store.validId(id)) return false;
    const file = path.join(this.reviewsDir, `${id}.json`);
    if (existsSync(file)) unlinkSync(file);
    this.index = this.index.filter((x) => x.id !== id);
    this.writeJson(this.indexFile, this.index);
    return true;
  }

  setMyColor(id, color) {
    const r = this.getReview(id);
    if (!r) return null;
    r.myColor = color === 'w' || color === 'b' ? color : null;
    this.saveReview(r);
    return r;
  }

  getProgress() {
    return this.readJson(path.join(this.dir, 'progress.json'), {});
  }

  recordAttempt(puzzleId, solved) {
    const all = this.getProgress();
    const p = all[puzzleId] || { attempts: 0, solved: 0, streak: 0 };
    p.attempts++;
    if (solved) {
      p.solved++;
      p.streak++;
    } else {
      p.streak = 0;
    }
    p.last = Date.now();
    // Simple spaced repetition: wait longer after each consecutive success.
    const days = solved ? [1, 3, 7, 21, 60][Math.min(p.streak - 1, 4)] : 0;
    p.due = Date.now() + days * 86400000;
    all[puzzleId] = p;
    this.writeJson(path.join(this.dir, 'progress.json'), all);
    return p;
  }

  getSettings() {
    return this.readJson(path.join(this.dir, 'settings.json'), {});
  }

  saveSettings(patch) {
    const s = { ...this.getSettings(), ...patch };
    this.writeJson(path.join(this.dir, 'settings.json'), s);
    return s;
  }

  /** Practice positions: the moments where you (myColor) made a mistake, blunder or miss. */
  puzzles() {
    const progress = this.getProgress();
    const out = [];
    for (const entry of this.index) {
      if (!entry.myColor) continue;
      const r = this.getReview(entry.id);
      if (!r) continue;
      for (const m of r.moves) {
        if (m.color !== r.myColor || !['mistake', 'blunder', 'miss'].includes(m.classification)) continue;
        const pos = r.positions[m.ply - 1];
        if (!pos?.lines?.length) continue;
        const id = `${r.id}:${m.ply}`;
        out.push({
          id,
          reviewId: r.id,
          ply: m.ply,
          fen: m.fenBefore,
          color: m.color,
          played: { san: m.san, uci: m.uci },
          classification: m.classification,
          winPctLoss: m.winPctLoss,
          tags: m.tags || [],
          explanation: m.explanation,
          lines: pos.lines,
          eval: pos.eval,
          opponent: r.players[m.color === 'w' ? 'b' : 'w'].name,
          date: r.date,
          progress: progress[id] || null,
        });
      }
    }
    return out;
  }
}

/** The small per-game record kept in index.json. */
export function summarize(r) {
  const mine = r.myColor ? r.moves.filter((m) => m.color === r.myColor) : [];
  const tags = {};
  for (const m of mine) {
    if (BAD_CLASSES.has(m.classification)) for (const t of m.tags || []) tags[t] = (tags[t] || 0) + 1;
  }
  const scoreFor = (c) => {
    if (r.result === '1/2-1/2') return 0.5;
    if (r.result === '1-0') return c === 'w' ? 1 : 0;
    if (r.result === '0-1') return c === 'b' ? 1 : 0;
    return null;
  };
  return {
    id: r.id,
    source: r.source,
    url: r.url,
    reviewedAt: r.reviewedAt,
    endTime: r.endTime || null,
    date: r.date,
    preset: r.preset,
    players: r.players,
    result: r.result,
    timeClass: r.timeClass,
    timeControl: r.timeControl,
    opening: r.opening,
    accuracy: r.accuracy,
    myColor: r.myColor,
    myScore: r.myColor ? scoreFor(r.myColor) : null,
    myCounts: r.myColor ? r.counts[r.myColor] : null,
    myPhases: r.myColor ? r.phases[r.myColor] : null,
    myTags: tags,
    moves: r.moves.length,
  };
}
