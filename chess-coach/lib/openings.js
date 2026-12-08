// Opening book built from the Lichess chess-openings tables (CC0), shipped in data/openings.
// Every position reached along a named line counts as "book"; positions that end a named line
// carry its ECO code and name.

import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { Chess } from 'chess.js';

/** Position key without the move counters, so transpositions match. */
export function epd(fen) {
  return fen.split(' ').slice(0, 4).join(' ');
}

let book = null;

function build(dir) {
  const positions = new Set();
  const names = new Map();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.tsv')).sort()) {
    const rows = readFileSync(path.join(dir, file), 'utf8').split('\n').slice(1);
    for (const row of rows) {
      const [eco, name, pgn] = row.split('\t');
      if (!pgn) continue;
      const chess = new Chess();
      const sans = pgn.replace(/\d+\.(\.\.)?/g, ' ').trim().split(/\s+/);
      let ok = true;
      for (const san of sans) {
        try {
          chess.move(san);
        } catch {
          ok = false;
          break;
        }
        positions.add(epd(chess.fen()));
      }
      if (!ok) continue;
      const key = epd(chess.fen());
      const prev = names.get(key);
      // Keep the shortest line's name for a transposed position: it is the most general one.
      if (!prev || prev.plies > sans.length) names.set(key, { eco, name, plies: sans.length });
    }
  }
  return { positions, names };
}

/** Loads the book, using a JSON cache in the user data folder when it is up to date. */
export function loadBook(openingsDir, cacheDir) {
  if (book) return book;
  const cacheFile = cacheDir ? path.join(cacheDir, 'book-cache.json') : null;
  const newest = Math.max(...readdirSync(openingsDir).map((f) => statSync(path.join(openingsDir, f)).mtimeMs));
  if (cacheFile && existsSync(cacheFile) && statSync(cacheFile).mtimeMs > newest) {
    try {
      const raw = JSON.parse(readFileSync(cacheFile, 'utf8'));
      book = { positions: new Set(raw.positions), names: new Map(raw.names) };
      return book;
    } catch {
      // Rebuild below.
    }
  }
  book = build(openingsDir);
  if (cacheFile) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ positions: [...book.positions], names: [...book.names] }));
    } catch {
      // A missing cache only costs start-up time.
    }
  }
  return book;
}

export function isBookPosition(fen) {
  return !!book && book.positions.has(epd(fen));
}

export function openingName(fen) {
  return book?.names.get(epd(fen)) || null;
}
