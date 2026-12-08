// Reads games from the chess.com Published-Data API (public, no login needed).
// Finished months never change, so they are cached on disk; the current month is cached briefly.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const API = 'https://api.chess.com/pub/player';
const HEADERS = { 'User-Agent': 'chess-coach (local game review app)', Accept: 'application/json' };
const memory = new Map();

export function validUsername(u) {
  return typeof u === 'string' && /^[A-Za-z0-9_-]{2,40}$/.test(u);
}

async function getJson(url) {
  const hit = memory.get(url);
  if (hit && hit.until > Date.now()) return hit.data;
  let res;
  try {
    res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
  } catch (err) {
    throw Object.assign(new Error(`Could not reach chess.com (${err.cause?.code || err.message}).`), { status: 502 });
  }
  if (res.status === 404) throw Object.assign(new Error('That chess.com player was not found.'), { status: 404 });
  if (res.status === 429) throw Object.assign(new Error('chess.com is rate-limiting requests; wait a minute and try again.'), { status: 429 });
  if (!res.ok) throw Object.assign(new Error(`chess.com answered ${res.status}.`), { status: 502 });
  const data = await res.json();
  memory.set(url, { data, until: Date.now() + 120000 });
  return data;
}

export async function listMonths(username) {
  const data = await getJson(`${API}/${username.toLowerCase()}/games/archives`);
  return (data.archives || []).map((url) => {
    const m = /\/(\d{4})\/(\d{2})$/.exec(url);
    return m ? { year: m[1], month: m[2] } : null;
  }).filter(Boolean).reverse();
}

function openingFromUrl(url) {
  if (!url) return null;
  const slug = url.split('/openings/')[1];
  if (!slug) return null;
  return decodeURIComponent(slug).replace(/-\d+\..*$/, '').replace(/-/g, ' ');
}

function gameId(g) {
  const fromUrl = /\/game\/(live|daily)\/(\d+)/.exec(g.url || '');
  if (fromUrl) return `cc-${fromUrl[1]}-${fromUrl[2]}`;
  return g.uuid ? `cc-${g.uuid}` : null;
}

function slim(g, username) {
  const me = username.toLowerCase();
  const myColor = g.white?.username?.toLowerCase() === me ? 'w' : g.black?.username?.toLowerCase() === me ? 'b' : null;
  return {
    id: gameId(g),
    url: g.url,
    pgn: g.pgn,
    endTime: g.end_time,
    timeClass: g.time_class,
    timeControl: g.time_control,
    rated: g.rated,
    rules: g.rules,
    white: { name: g.white?.username, rating: g.white?.rating, result: g.white?.result },
    black: { name: g.black?.username, rating: g.black?.rating, result: g.black?.result },
    accuracies: g.accuracies || null,
    opening: openingFromUrl(g.eco),
    myColor,
  };
}

export async function listGames(username, year, month, cacheDir) {
  const now = new Date();
  const isPast = +year < now.getUTCFullYear() || (+year === now.getUTCFullYear() && +month < now.getUTCMonth() + 1);
  const file = path.join(cacheDir, username.toLowerCase(), `${year}-${month}.json`);
  let data = null;
  if (isPast && existsSync(file)) {
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { data = null; }
  }
  if (!data) {
    data = await getJson(`${API}/${username.toLowerCase()}/games/${year}/${month}`);
    if (isPast) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(data));
    }
  }
  return (data.games || [])
    .filter((g) => g.pgn && g.rules === 'chess' && gameId(g))
    .map((g) => slim(g, username))
    .sort((a, b) => b.endTime - a.endTime);
}
