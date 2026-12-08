// Optional natural-language coaching from a local LLM served by Ollama (https://ollama.com).
// The model is only given facts computed by the engine and the tactic detector, and is told
// not to invent moves, so its job is wording, not chess calculation.

import { formatEvalFor, CLASSIFICATIONS } from '../public/js/shared/scoring.js';
import { formatLine } from './tactics.js';

export const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');

export async function ollamaStatus() {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { available: false, models: [] };
    const data = await res.json();
    const models = (data.models || []).map((m) => m.name).filter((n) => !/embed/i.test(n));
    return { available: true, models };
  } catch {
    return { available: false, models: [] };
  }
}

const SYSTEM = `You are a warm, encouraging chess coach reviewing a student's game.
You are given facts that a chess engine has already verified. Rules:
- Use only the moves and lines given to you. Never invent moves, squares or variations.
- Do not contradict the classification or the engine lines.
- Explain the idea in plain language: what the move overlooked or achieved, and the general
  principle the student can reuse in future games.
- Keep it short: 3 to 5 sentences, no headings, no lists.`;

const colorName = (c) => (c === 'w' ? 'White' : 'Black');

export function movePrompt(review, ply) {
  const m = review.moves[ply - 1];
  if (!m) throw Object.assign(new Error('No such move'), { status: 404 });
  const before = review.positions[ply - 1];
  const after = review.positions[ply];
  const lines = [];
  lines.push(`Student plays ${review.myColor ? colorName(review.myColor) : 'both sides'}. The move being discussed was played by ${colorName(m.color)}.`);
  lines.push(`Position before the move (FEN): ${m.fenBefore}`);
  lines.push(`Move played: ${m.moveNumber}${m.color === 'w' ? '.' : '...'}${m.san} — classified as ${CLASSIFICATIONS[m.classification].label}.`);
  lines.push(`Evaluation for ${colorName(m.color)}: before ${formatEvalFor(m.evalBefore, m.color)}, after ${formatEvalFor(m.evalAfter, m.color)}.`);
  if (before.lines[0]) lines.push(`Engine's best move: ${before.lines[0].san[0]}; best line: ${formatLine(before.fen, before.lines[0].san, 8)}.`);
  if (before.lines[1]) lines.push(`Second-best line: ${formatLine(before.fen, before.lines[1].san, 6)} (evaluation for ${colorName(m.color)}: ${formatEvalFor(before.lines[1].eval, m.color)}).`);
  if (after?.lines[0]) lines.push(`Opponent's best reply after the move: ${formatLine(after.fen, after.lines[0].san, 8)}.`);
  if (m.tags?.length) lines.push(`Detected motifs: ${m.tags.join(', ')}.`);
  lines.push(`Automatic explanation: ${m.explanation}`);
  lines.push(`Game phase: ${m.phase}.${m.timeSpent != null ? ` Time spent on the move: ${m.timeSpent} s.` : ''}`);
  lines.push('Explain this move to the student.');
  return lines.join('\n');
}

export function gamePrompt(review) {
  const c = review.myColor;
  const lines = [];
  lines.push(`Game: ${review.players.w.name} (White) vs ${review.players.b.name} (Black), result ${review.result}${review.opening ? `, opening ${review.opening.name}` : ''}.`);
  lines.push(`The student played ${c ? colorName(c) : 'both sides (review both)'}.`);
  lines.push(`Accuracy: White ${review.accuracy.w}, Black ${review.accuracy.b}.`);
  for (const side of c ? [c] : ['w', 'b']) {
    const counts = Object.entries(review.counts[side]).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ');
    lines.push(`${colorName(side)} move classifications: ${counts}.`);
    const ph = review.phases[side];
    lines.push(`${colorName(side)} accuracy by phase: opening ${ph.opening ?? '-'}, middlegame ${ph.middlegame ?? '-'}, endgame ${ph.endgame ?? '-'}.`);
    const key = review.moves.filter((m) => m.color === side && ['mistake', 'blunder', 'miss', 'brilliant', 'great'].includes(m.classification));
    for (const m of key.slice(0, 8)) {
      lines.push(`- ${m.moveNumber}${m.color === 'w' ? '.' : '...'}${m.san} (${m.classification}${m.tags?.length ? `; ${m.tags.join(', ')}` : ''}): ${m.explanation}`);
    }
  }
  lines.push('Write a short game summary for the student: what went well, the 2 or 3 most important lessons, and one concrete habit to practise. Use at most 8 sentences.');
  return lines.join('\n');
}

/** Streams the model's answer as plain text into `res` (a Node ServerResponse). */
export async function streamChat({ model, prompt, res, signal }) {
  const upstream = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      options: { temperature: 0.3 },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
    }),
    signal,
  });
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    throw Object.assign(new Error(`Ollama answered ${upstream.status}: ${text.slice(0, 200)}`), { status: 502 });
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
  const decoder = new TextDecoder();
  let buf = '';
  let inThink = false;
  for await (const chunk of upstream.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      // Reasoning models wrap their thinking in <think> tags; only the answer is shown.
      let rest = msg.message?.content || '';
      let text = '';
      while (rest) {
        if (inThink) {
          const end = rest.indexOf('</think>');
          if (end < 0) break;
          inThink = false;
          rest = rest.slice(end + 8);
        } else {
          const start = rest.indexOf('<think>');
          if (start < 0) { text += rest; break; }
          text += rest.slice(0, start);
          inThink = true;
          rest = rest.slice(start + 7);
        }
      }
      if (text) res.write(text);
    }
  }
  res.end();
}
