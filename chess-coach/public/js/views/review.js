// Review view: the game on a board with the coach, move classifications, evaluation graph,
// summary, live engine lines, variations and "retry the mistake" practice.
import { Chess } from 'chess.js';
import { api } from '../api.js';
import { h, clsIcon, badgeSvg, toast, fmtClock, fmtDate, moveLabel } from '../ui.js';
import { Board, arrow } from '../board.js';
import { EvalGraph } from '../graph.js';
import { judgeMove } from '../trainer.js';
import { state, openReview } from '../app.js';
import {
  CLASSIFICATIONS, CLASS_ORDER, BAD_CLASSES, formatEval, formatEvalFor,
} from '../shared/scoring.js';

const KEY_CLASSES = new Set(['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder']);
const colorName = (c) => (c === 'w' ? 'White' : 'Black');

function article(label) {
  return /^[AEIOU]/i.test(label) ? 'an' : 'a';
}

function headlineFor(m) {
  const label = CLASSIFICATIONS[m.classification].label.toLowerCase();
  switch (m.classification) {
    case 'best': return `${m.san} is best`;
    case 'book': return `${m.san} is a book move`;
    case 'forced': return `${m.san} is forced`;
    case 'brilliant': return `${m.san} is brilliant`;
    case 'great': return `${m.san} is a great move`;
    case 'excellent': return `${m.san} is excellent`;
    case 'good': return `${m.san} is good`;
    case 'miss': return `${m.san} is a miss`;
    default: return `${m.san} is ${article(label)} ${label}`;
  }
}

/** "12.Nf3 Nc6 13.Bb5" from a FEN and SAN moves. */
function lineText(fen, sans, max = 10) {
  const parts = fen.split(' ');
  let no = +parts[5] || 1;
  let turn = parts[1];
  return sans.slice(0, max).map((s, i) => {
    let t = s;
    if (turn === 'w') t = `${no}.${s}`;
    else if (i === 0) t = `${no}…${s}`;
    if (turn === 'b') no++;
    turn = turn === 'w' ? 'b' : 'w';
    return t;
  }).join(' ');
}

function evalChip(ev) {
  const white = ev.type === 'mate' ? (ev.value > 0 || (ev.value === 0 && ev.winner === 'w')) : ev.value >= 0;
  return h(`span.ev.${white ? 'pos' : 'neg'}`, formatEval(ev));
}

export async function reviewView(root, [idParam]) {
  const id = idParam || state.lastReviewId;
  if (!id) {
    const list = await api.reviews().catch(() => []);
    if (list.length) {
      openReview(list[0].id);
      return null;
    }
    root.append(h('div.card.empty', h('div.big', '🔍'), h('div', 'No reviewed games yet.'),
      h('div', { style: { marginTop: '12px' } }, h('a.btn.primary', { href: '#/import' }, 'Import a game'))));
    return null;
  }
  let review;
  try {
    review = await api.review(id);
  } catch (err) {
    if (err.status === 404) {
      sessionStorage.removeItem('lastReviewId');
      state.lastReviewId = null;
    }
    root.append(h('div.card.empty', h('div.big', '⚠️'), err.message, h('div', { style: { marginTop: '12px' } }, h('a.btn', { href: '#/import' }, 'Back to import'))));
    return null;
  }
  state.lastReviewId = id;
  sessionStorage.setItem('lastReviewId', id);

  const N = review.moves.length;
  const ollama = () => state.status?.ollama?.available && state.status?.ollama?.model;
  const s = {
    ply: 0,
    variation: null, // { basePly, moves: [{ uci, san, fen }] }
    retry: null, // { ply, result, busy }
    tab: 'moves',
    showBest: true,
    ai: new Map(),
    live: null, // { fen, lines, depth }
    liveAbort: null,
  };

  // ---------- layout ----------
  const board = new Board({ onMove: (uci) => onBoardMove(uci) });
  board.setOrientation(review.myColor === 'b' ? 'b' : 'w');
  const topBar = h('div.player-bar');
  const bottomBar = h('div.player-bar');
  const banner = h('div.banner.hidden');
  const controls = h('div.controls',
    h('button.icon-btn', { title: 'First move (Home)', onclick: () => go(0) }, '⏮'),
    h('button.icon-btn', { title: 'Previous (←)', onclick: () => step(-1) }, '◀'),
    h('button.icon-btn', { title: 'Next (→)', onclick: () => step(1) }, '▶'),
    h('button.icon-btn', { title: 'Last move (End)', onclick: () => go(N) }, '⏭'),
    h('div.grow'),
    h('button.icon-btn', { title: 'Previous key moment', onclick: () => keyMoment(-1) }, '⤺'),
    h('button.icon-btn', { title: 'Next key moment', onclick: () => keyMoment(1) }, '⤻'),
    h('button.icon-btn', { title: 'Flip board (F)', onclick: () => { board.flip(); renderPlayers(); } }, '⇅'));
  const boardCol = h('div.board-col', topBar, board.el, bottomBar, controls);

  const coachEl = h('div.coach');
  const graph = new EvalGraph({ review, onSelect: (p) => go(p) });
  const tabsEl = h('div.tabs');
  const tabBody = h('div.tab-body');
  const side = h('div.side', banner, coachEl, graph.el, h('div', tabsEl, tabBody));
  root.append(h('div.review', boardCol, side));

  // ---------- helpers ----------
  const displayedFen = () => {
    if (s.retry) {
      const r = s.retry;
      if (r.pendingFen && (r.busy || r.result?.ok)) return r.pendingFen;
      return review.moves[r.ply - 1].fenBefore;
    }
    if (s.variation?.moves.length) return s.variation.moves.at(-1).fen;
    return review.positions[s.variation ? s.variation.basePly : s.ply].fen;
  };
  const isKey = (m) => KEY_CLASSES.has(m.classification) && (!review.myColor || m.color === review.myColor);

  function keyMoment(dir) {
    const from = s.variation ? s.variation.basePly : s.ply;
    const list = review.moves.filter(isKey).map((m) => m.ply);
    const target = dir > 0 ? list.find((p) => p > from) : [...list].reverse().find((p) => p < from);
    if (target != null) go(target);
    else toast(dir > 0 ? 'No more key moments after this move.' : 'No key moments before this move.');
  }

  function step(d) {
    if (s.retry) return;
    if (s.variation) {
      if (d < 0) {
        s.variation.moves.pop();
        if (s.variation.moves.length === 0) {
          const base = s.variation.basePly;
          s.variation = null;
          go(base);
          return;
        }
        render();
      }
      return;
    }
    go(s.ply + d);
  }

  function go(ply) {
    s.ply = Math.max(0, Math.min(N, ply));
    s.variation = null;
    s.retry = null;
    render();
  }

  // ---------- board moves ----------
  async function onBoardMove(uci) {
    if (s.retry) return onRetryMove(uci);
    const fen = displayedFen();
    const chess = new Chess(fen);
    let mv;
    try {
      mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      render();
      return;
    }
    if (!s.variation) {
      const next = review.moves[s.ply];
      if (next && next.uci === mv.lan) {
        go(s.ply + 1);
        return;
      }
      s.variation = { basePly: s.ply, moves: [] };
    }
    s.variation.moves.push({ uci: mv.lan, san: mv.san, fen: chess.fen() });
    render();
  }

  function playLine(baseFen, ucis, basePly) {
    s.retry = null;
    s.variation = { basePly, moves: [] };
    const chess = new Chess(baseFen);
    for (const u of ucis) {
      try {
        const mv = chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
        s.variation.moves.push({ uci: mv.lan, san: mv.san, fen: chess.fen() });
      } catch {
        break;
      }
    }
    render();
  }

  // ---------- retry ----------
  function startRetry(ply) {
    s.variation = null;
    s.ply = ply;
    s.retry = { ply, result: null, busy: false, attempts: 0 };
    render();
  }

  async function onRetryMove(uci) {
    const m = review.moves[s.retry.ply - 1];
    const pos = review.positions[s.retry.ply - 1];
    s.retry.busy = true;
    s.retry.result = null;
    s.retry.pendingUci = uci;
    const after = new Chess(m.fenBefore);
    after.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    s.retry.pendingFen = after.fen();
    render();
    try {
      const res = await judgeMove({ fen: m.fenBefore, uci, lines: pos.lines, mistakeUci: m.uci, originalLoss: m.winPctLoss });
      if (!s.retry) return;
      s.retry.busy = false;
      s.retry.attempts++;
      s.retry.result = res;
      render();
      if (res.ok) {
        const id = `${review.id}:${m.ply}`;
        if (review.myColor === m.color) api.puzzleResult(id, s.retry.attempts === 1).catch(() => {});
      }
    } catch (err) {
      if (s.retry) s.retry.busy = false;
      toast(err.message, true);
      render();
    }
  }

  // ---------- live engine ----------
  let liveTimer = null;
  function wantLive() {
    if (s.retry) return false; // never give away the answer
    return s.tab === 'engine' || (s.variation && s.variation.moves.length > 0);
  }

  function scheduleLive() {
    clearTimeout(liveTimer);
    if (!wantLive()) return;
    const fen = displayedFen();
    if (s.live?.fen === fen && s.live.final) return;
    liveTimer = setTimeout(() => runLive(fen), 120);
  }

  async function runLive(fen) {
    s.liveAbort?.abort();
    const ac = new AbortController();
    s.liveAbort = ac;
    const chess = new Chess(fen);
    if (chess.isGameOver()) {
      s.live = { fen, lines: [], final: true, over: true };
      renderEngine();
      renderBoardEval();
      if (s.variation) renderCoach();
      return;
    }
    const sign = chess.turn() === 'w' ? 1 : -1;
    const toLines = (res) => res.lines.map((l) => {
      const sans = [];
      const c = new Chess(fen);
      for (const u of l.pv.slice(0, 14)) {
        try { sans.push(c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san); } catch { break; }
      }
      return { eval: { type: l.score.type, value: l.score.value * sign }, uci: l.pv, san: sans, depth: l.depth };
    });
    try {
      // A quick pass first so something appears at once, then a deeper one.
      for (const [depth, movetime, final] of [[10, 800, false], [20, 6000, true]]) {
        const res = await api.analyze({ fen, depth, multipv: 3, movetime }, ac.signal);
        if (ac.signal.aborted || displayedFen() !== fen) return;
        s.live = { fen, lines: toLines(res), depth: res.lines[0]?.depth, final };
        renderEngine();
        renderBoardEval();
        if (s.variation) renderCoach();
      }
    } catch (err) {
      if (err.name !== 'AbortError' && err.status !== 409) toast(`Engine: ${err.message}`, true);
    }
  }

  // ---------- rendering ----------
  function shapesFor() {
    const shapes = [];
    if (s.retry) {
      const r = s.retry.result;
      if (r && !r.ok && r.revealed) shapes.push(arrow(r.best.uci[0], 'green'));
      return shapes;
    }
    if (s.variation) return shapes;
    if (s.ply > 0) {
      const m = review.moves[s.ply - 1];
      shapes.push({ orig: m.to, customSvg: { html: badgeSvg(m.classification) } });
      const prev = review.positions[s.ply - 1];
      if (s.showBest && prev.lines[0] && !['best', 'book', 'forced', 'brilliant', 'great'].includes(m.classification) && prev.lines[0].uci[0] !== m.uci) {
        shapes.push(arrow(prev.lines[0].uci[0], 'green'));
      }
    }
    return shapes;
  }

  function renderBoard() {
    const fen = displayedFen();
    let lastMove;
    if (s.retry) lastMove = s.retry.pendingFen && displayedFen() === s.retry.pendingFen ? s.retry.pendingUci : undefined;
    else if (s.variation?.moves.length) lastMove = s.variation.moves.at(-1).uci;
    else {
      const p = s.variation ? s.variation.basePly : s.ply;
      lastMove = p > 0 ? review.moves[p - 1].uci : undefined;
    }
    const retryColor = s.retry ? review.moves[s.retry.ply - 1].color : null;
    board.set({
      fen,
      lastMove,
      shapes: shapesFor(),
      interactive: !s.retry || (!s.retry.busy && !s.retry.result?.ok),
      onlyColor: retryColor,
    });
    renderBoardEval();
  }

  function renderBoardEval() {
    const fen = displayedFen();
    if (!s.variation && !s.retry) {
      board.setEval(review.positions[s.ply].eval);
    } else if (s.retry) {
      board.setEval(review.positions[s.retry.ply - 1].eval);
    } else if (s.live?.fen === fen && s.live.lines[0]) {
      board.setEval(s.live.lines[0].eval);
    }
  }

  function clockAt(color, ply) {
    for (let i = Math.min(ply, N) - 1; i >= 0; i--) {
      const m = review.moves[i];
      if (m.color === color && m.clock != null) return m.clock;
    }
    const tc = /^(\d+)/.exec(review.timeControl || '');
    return tc && review.timeControl.indexOf('/') < 0 ? +tc[1] : null;
  }

  function renderPlayers() {
    const bottomColor = board.orientation === 'white' ? 'w' : 'b';
    const topColor = bottomColor === 'w' ? 'b' : 'w';
    const p = s.variation ? s.variation.basePly : s.retry ? s.retry.ply - 1 : s.ply;
    const bar = (el, c) => {
      const pl = review.players[c];
      const clock = clockAt(c, p);
      el.replaceChildren(...[
        h(`div.avatar.${c}`, c === 'w' ? '♔' : '♚'),
        h('span', pl.name), pl.rating ? h('span.rating', `(${pl.rating})`) : null,
        review.myColor === c ? h('span.chip', 'You') : null,
        clock != null ? h('span.clock', fmtClock(clock)) : null].filter(Boolean));
    };
    bar(topBar, topColor);
    bar(bottomBar, bottomColor);
  }

  function renderBanner() {
    if (s.retry) {
      const m = review.moves[s.retry.ply - 1];
      banner.className = 'banner retry';
      banner.replaceChildren(
        h('span', `🎯 Retry: find a better move than ${m.san} for ${colorName(m.color)}`),
        h('div.spacer'),
        h('button.btn.small', { onclick: () => go(s.retry.ply) }, 'Back to game'));
      return;
    }
    if (s.variation) {
      const base = review.positions[s.variation.basePly].fen;
      banner.className = 'banner';
      banner.replaceChildren(
        h('span', '🔀 Variation'),
        h('span.line', lineText(base, s.variation.moves.map((x) => x.san), 20)),
        h('div.spacer'),
        h('button.btn.small', { onclick: () => step(-1), title: 'Take back (←)' }, '↶'),
        h('button.btn.small', { onclick: () => go(s.variation.basePly) }, 'Back to game'));
      return;
    }
    banner.className = 'banner hidden';
  }

  function coachButtons(m, prevPos) {
    const btns = [];
    const bad = BAD_CLASSES.has(m.classification);
    if (prevPos.lines[0] && prevPos.lines[0].uci[0] !== m.uci && !['book', 'forced'].includes(m.classification)) {
      btns.push(h('button.btn.small', { onclick: () => playLine(prevPos.fen, prevPos.lines[0].uci.slice(0, 10), m.ply - 1) }, `Show best (${prevPos.lines[0].san[0]})`));
    }
    if (bad) btns.push(h('button.btn.small.primary', { onclick: () => startRetry(m.ply) }, '🎯 Retry'));
    const after = review.positions[m.ply];
    if (bad && after.lines[0]) {
      btns.push(h('button.btn.small', { onclick: () => playLine(after.fen, after.lines[0].uci.slice(0, 10), m.ply), title: 'The opponent\'s best reply' }, 'Show threat'));
    }
    if (ollama()) btns.push(aiButton(m.ply));
    btns.push(h('button.btn.small.ghost', { onclick: () => keyMoment(1) }, 'Next key moment ⤻'));
    return h('div.actions', btns);
  }

  function aiButton(ply) {
    return h('button.btn.small', {
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const key = ply || 'game';
        s.ai.set(key, '…');
        renderCoach();
        try {
          await api.coach({ reviewId: review.id, ply: ply || undefined }, (text) => {
            s.ai.set(key, text);
            const el = coachEl.querySelector('.ai');
            if (el && el.dataset.key === String(key)) el.textContent = text;
          });
        } catch (err) {
          s.ai.set(key, `⚠️ ${err.message}`);
        }
        renderCoach();
      },
    }, '✨ Explain (AI)');
  }

  function renderCoach() {
    const bubble = h('div.bubble');
    coachEl.replaceChildren(h('div.face', '♞'), bubble);
    if (s.retry) {
      const m = review.moves[s.retry.ply - 1];
      const r = s.retry.result;
      bubble.append(h('div.headline', clsIcon(m.classification, 'lg'), `Find a better move than ${m.san}`));
      if (s.retry.busy) bubble.append(h('div.feedback.info', 'Checking your move with the engine…'));
      else if (!r) bubble.append(h('div.text', `It's ${colorName(m.color)} to move. Drag a piece to try a move. Take your time and look for checks, captures and threats.`));
      else if (r.same) bubble.append(h('div.feedback.bad', `${r.san} is the move from the game. Try something else!`));
      else if (r.ok) {
        bubble.append(h('div.feedback.ok', r.best.uci[0] === s.retry.pendingUci
          ? `✅ ${r.san} is the best move! ${lineText(m.fenBefore, r.best.san, 6)}`
          : `✅ ${r.san} works too (${formatEvalFor(r.eval, m.color)} for ${colorName(m.color)}). The engine's top choice was ${r.best.san[0]}.`));
      } else if (r.closer) {
        bubble.append(h('div.feedback.bad', `Closer — ${r.san} (${formatEvalFor(r.eval, m.color)} for ${colorName(m.color)}) is better than ${m.san}, but there is something stronger. Try again!`));
      } else {
        bubble.append(h('div.feedback.bad', `❌ ${r.san} is not it (${formatEvalFor(r.eval, m.color)} for ${colorName(m.color)}). Try again!`));
      }
      const actions = h('div.actions');
      if (r && !r.ok && !r.revealed) {
        actions.append(h('button.btn.small', { onclick: () => { r.revealed = true; render(); } }, 'Hint: show the move'));
      }
      if (r?.revealed || r?.ok) {
        actions.append(h('button.btn.small', { onclick: () => { const pos = review.positions[s.retry.ply - 1]; playLine(pos.fen, pos.lines[0].uci.slice(0, 10), s.retry.ply - 1); } }, 'Play the solution'));
      }
      actions.append(h('button.btn.small.ghost', { onclick: () => go(s.retry.ply) }, 'Back to game'));
      bubble.append(actions);
      return;
    }

    if (s.variation) {
      const fen = displayedFen();
      const live = s.live?.fen === fen ? s.live : null;
      bubble.append(h('div.headline', '🔀 Exploring a variation',
        live?.lines[0] ? h('span.eval', evalChip(live.lines[0].eval)) : null));
      bubble.append(h('div.text', live?.lines[0]
        ? `Engine's best here: ${lineText(fen, live.lines[0].san, 8)} (depth ${live.depth}).`
        : (live?.over ? 'The game is over in this position.' : 'Thinking…')));
      bubble.append(h('div.actions', h('button.btn.small', { onclick: () => go(s.variation.basePly) }, 'Back to game')));
      return;
    }

    if (s.ply === 0) {
      const me = review.myColor;
      const acc = review.accuracy;
      bubble.append(h('div.headline', '📋 Game review'));
      const PLURAL = { blunder: 'blunders', mistake: 'mistakes', miss: 'misses', inaccuracy: 'inaccuracies' };
      const counts = (c) => ['blunder', 'mistake', 'miss', 'inaccuracy']
        .map((k) => (review.counts[c][k] ? `${review.counts[c][k]} ${review.counts[c][k] > 1 ? PLURAL[k] : k}` : null))
        .filter(Boolean).join(', ') || 'no errors';
      const lines = [];
      if (review.opening) lines.push(`Opening: ${review.opening.name}.`);
      if (me) lines.push(`Your accuracy: ${acc[me]} (opponent ${acc[me === 'w' ? 'b' : 'w']}). You made ${counts(me)}.`);
      else lines.push(`Accuracy — White ${acc.w}, Black ${acc.b}. White: ${counts('w')}. Black: ${counts('b')}.`);
      bubble.append(h('div.text', lines.join(' ')));
      const actions = h('div.actions', h('button.btn.small.primary', { onclick: () => go(1) }, 'Start review ▶'),
        h('button.btn.small', { onclick: () => keyMoment(1) }, 'First key moment ⤻'));
      if (ollama()) actions.append(aiButton(0));
      bubble.append(actions);
      const ai = s.ai.get('game');
      if (ai) bubble.append(h('div.ai', { 'data-key': 'game' }, ai));
      return;
    }

    const m = review.moves[s.ply - 1];
    const prevPos = review.positions[s.ply - 1];
    bubble.append(h('div.headline', clsIcon(m.classification, 'lg'), headlineFor(m),
      h('span.eval', evalChip(review.positions[s.ply].eval))));
    bubble.append(h('div.text', m.explanation));
    if (m.timeSpent != null) bubble.append(h('div.small.muted', { style: { marginTop: '6px' } }, `⏱ ${m.timeSpent}s spent on this move`));
    bubble.append(coachButtons(m, prevPos));
    const ai = s.ai.get(m.ply);
    if (ai) bubble.append(h('div.ai', { 'data-key': String(m.ply) }, ai));
  }

  let moveCells = [];
  function buildMoves() {
    const grid = h('div.moves');
    moveCells = [];
    const firstBlack = review.moves[0]?.color === 'b';
    let rowIdx = 0;
    const addRow = (no, white, black) => {
      const alt = rowIdx++ % 2 === 1 ? '.row-alt' : '';
      grid.append(h(`div.no${alt}`, `${no}.`), white || h(`div${alt}`), black || h(`div${alt}`));
    };
    const cell = (m) => {
      const show = !['good', 'excellent', 'forced'].includes(m.classification);
      const el = h('div.mv', { onclick: () => go(m.ply), title: CLASSIFICATIONS[m.classification].label },
        show ? clsIcon(m.classification) : h('span', { style: { width: '18px', flex: 'none' } }),
        h('span.san', m.san),
        m.timeSpent != null ? h('span.t', `${m.timeSpent < 10 ? m.timeSpent.toFixed(1) : Math.round(m.timeSpent)}s`) : null);
      moveCells[m.ply] = el;
      return el;
    };
    let i = 0;
    if (firstBlack) {
      addRow(review.moves[0].moveNumber, null, cell(review.moves[0]));
      i = 1;
    }
    for (; i < N; i += 2) {
      const w = review.moves[i];
      const b = review.moves[i + 1];
      addRow(w.moveNumber, cell(w), b ? cell(b) : null);
    }
    return grid;
  }
  const movesGrid = buildMoves();

  function highlightMove() {
    for (const el of moveCells) el?.classList.remove('current');
    const p = s.variation ? s.variation.basePly : s.retry ? s.retry.ply : s.ply;
    const el = moveCells[p];
    if (el) {
      el.classList.add('current');
      if (s.tab === 'moves') el.scrollIntoView({ block: 'nearest' });
    }
  }

  function buildSummary() {
    const wrap = h('div');
    const acc = review.accuracy;
    const box = (c) => h(`div.acc-box.${c}`,
      h('div.name', `${review.players[c].name}${review.myColor === c ? ' (you)' : ''}`),
      h('div.num', acc[c] != null ? acc[c].toFixed(1) : '–'),
      h('div.small.muted', 'Accuracy'),
      review.chesscomAccuracy ? h('div.cc', `chess.com: ${review.chesscomAccuracy[c === 'w' ? 'white' : 'black']?.toFixed?.(1) ?? '–'}`) : null);
    wrap.append(h('div.acc-row', box('w'), box('b')));

    const table = h('table.count-table');
    for (const k of CLASS_ORDER) {
      const nw = review.counts.w[k];
      const nb = review.counts.b[k];
      const jump = (c) => {
        const target = review.moves.find((m) => m.color === c && m.classification === k);
        if (target) { go(target.ply); setTab('moves'); }
      };
      table.append(h(`tr${nw + nb === 0 ? '.zero' : ''}`,
        h('td.n', { onclick: () => jump('w'), title: 'Jump to White\'s first' }, nw),
        h('td.lbl', clsIcon(k), CLASSIFICATIONS[k].label),
        h('td.n', { onclick: () => jump('b'), title: 'Jump to Black\'s first' }, nb)));
    }
    wrap.append(table);

    const phaseIcon = (v) => (v == null ? '–' : v >= 90 ? '★' : v >= 80 ? '👍' : v >= 65 ? '•' : '⚠');
    const phases = (c) => h('div.phase-row', ...['opening', 'middlegame', 'endgame'].map((ph) =>
      h('div.phase', h('div.muted', ph[0].toUpperCase() + ph.slice(1)),
        h('div.v', review.phases[c][ph] != null ? `${phaseIcon(review.phases[c][ph])} ${review.phases[c][ph].toFixed(0)}` : '–'))));
    const showColors = review.myColor ? [review.myColor] : ['w', 'b'];
    for (const c of showColors) {
      wrap.append(h('h3', { style: { marginTop: '16px' } }, `${review.myColor ? 'Your' : colorName(c)} play by phase`), phases(c));
    }

    for (const t of review.takeaways.filter((x) => showColors.includes(x.color))) {
      const items = [];
      for (const l of t.lessons.slice(0, 4)) items.push(h('li', `${l.text} (${l.count}×).`));
      if (t.worst) {
        items.push(h('li', 'Biggest swing: ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); go(t.worst.ply); setTab('moves'); } },
          moveLabel(review.moves[t.worst.ply - 1])), ` (${CLASSIFICATIONS[t.worst.classification].label.toLowerCase()}).`));
      }
      const phaseErr = Object.entries(t.errorsByPhase).sort((a, b) => b[1] - a[1])[0];
      if (phaseErr && phaseErr[1] >= 2) items.push(h('li', `Most of the errors came in the ${phaseErr[0]} (${phaseErr[1]}).`));
      if (t.quickErrors) items.push(h('li', `${t.quickErrors} serious error${t.quickErrors > 1 ? 's were' : ' was'} played in under 3 seconds — slow down in critical positions.`));
      if (items.length) {
        wrap.append(h('h3', { style: { marginTop: '16px' } }, `Key takeaways${review.myColor ? '' : ` — ${colorName(t.color)}`}`), h('ul.lessons', items));
      }
    }

    if (!review.myColor) {
      wrap.append(h('div.feedback.info', { style: { marginTop: '16px' } }, 'Which side were you? This focuses the review and the Learn page on your moves. ',
        h('div.actions', h('button.btn.small', { onclick: () => setColor('w') }, 'I was White'),
          h('button.btn.small', { onclick: () => setColor('b') }, 'I was Black'))));
    }

    const meta = [];
    if (review.opening) meta.push(`${review.opening.eco} · ${review.opening.name}`);
    if (review.termination) meta.push(review.termination);
    meta.push(`${fmtDate(review.date)} · ${review.timeControl || ''} · ${review.result}`);
    meta.push(`Analyzed with ${review.engine || 'Stockfish'} at depth ${review.depth}`);
    wrap.append(h('div.small.muted', { style: { marginTop: '16px', lineHeight: 1.6 } }, meta.map((x) => h('div', x)),
      review.url ? h('div', h('a', { href: review.url, target: '_blank', rel: 'noopener' }, 'Open on chess.com ↗')) : null));
    return wrap;
  }

  async function setColor(c) {
    await api.setColor(review.id, c);
    review.myColor = c;
    toast(`Saved: you played ${colorName(c)}.`);
    board.setOrientation(c);
    summaryEl = buildSummary();
    render();
  }

  let summaryEl = buildSummary();
  const engineEl = h('div.lines');

  function renderEngine() {
    if (s.tab !== 'engine') return;
    if (s.retry) {
      engineEl.replaceChildren(h('div.depth', 'The engine is hidden while you retry — no peeking!'));
      return;
    }
    const fen = displayedFen();
    const live = s.live?.fen === fen ? s.live : null;
    const stored = !s.variation && !s.retry ? review.positions[s.ply] : null;
    const lines = live?.lines?.length ? live.lines : stored?.lines || [];
    const depth = live?.lines?.length ? live.depth : stored ? review.depth : null;
    engineEl.replaceChildren(
      h('div.depth', live?.over ? 'Game over' : lines.length ? `Depth ${depth}${live && !live.final ? ' · thinking…' : ''}` : 'Thinking…'),
      ...lines.map((l) => h('div.ln', {
        onclick: () => { if (!s.retry) onBoardMove(l.uci[0]); },
        title: 'Play this move on the board',
      }, evalChip(l.eval), h('span.pv', lineText(fen, l.san, 12)))));
  }

  function setTab(t) {
    s.tab = t;
    renderTabs();
    scheduleLive();
  }

  function renderTabs() {
    tabsEl.replaceChildren(...[['moves', 'Moves'], ['summary', 'Summary'], ['engine', 'Engine']].map(([k, label]) =>
      h(`button${s.tab === k ? '.active' : ''}`, { onclick: () => setTab(k) }, label)));
    tabBody.replaceChildren(s.tab === 'moves' ? movesGrid : s.tab === 'summary' ? summaryEl : engineEl);
    if (s.tab === 'engine') renderEngine();
    if (s.tab === 'moves') highlightMove();
  }

  function render() {
    renderBanner();
    renderBoard();
    renderPlayers();
    renderCoach();
    graph.setPly(s.variation ? s.variation.basePly : s.retry ? s.retry.ply : s.ply);
    highlightMove();
    renderEngine();
    scheduleLive();
  }

  const onKey = (e) => {
    if (e.target.closest('input, textarea, select')) return;
    if (e.key === 'ArrowLeft') { step(-1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { step(1); e.preventDefault(); }
    else if (e.key === 'Home') { go(0); e.preventDefault(); }
    else if (e.key === 'End') { go(N); e.preventDefault(); }
    else if (e.key === 'f') { board.flip(); renderPlayers(); }
  };
  window.addEventListener('keydown', onKey);

  setTab('summary');
  render();
  requestAnimationFrame(() => graph.draw());

  return () => {
    window.removeEventListener('keydown', onKey);
    s.liveAbort?.abort();
    clearTimeout(liveTimer);
    board.resizeObserver.disconnect();
    graph.resizeObserver.disconnect();
    board.cg.destroy();
  };
}
