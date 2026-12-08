// Learn view: patterns across all your reviewed games, and practice on your own past mistakes.
import { Chess } from 'chess.js';
import { api } from '../api.js';
import { h, clsIcon, toast, fmtDate, resultBadge, TAG_LABELS } from '../ui.js';
import { Board, arrow } from '../board.js';
import { judgeMove } from '../trainer.js';
import { openReview } from '../app.js';
import { CLASSIFICATIONS, formatEvalFor } from '../shared/scoring.js';

const LESSONS = {
  hangsPiece: 'Before you move, ask: "What does this leave undefended?" Check every piece the move stops protecting.',
  allowsMate: 'After choosing a move, look at every check your opponent could give. King safety comes first.',
  missedMate: 'When the enemy king is exposed, look at all checks first — forcing moves can end the game.',
  allowsFork: 'Keep pieces on squares that a knight or queen cannot hit at the same time as your king.',
  missedFork: 'Look for one move that attacks two things at once, especially with knights and queens.',
  missedCapture: 'Each turn, check whether your opponent has left anything undefended.',
  missedTactic: 'Scan for checks, captures and threats on every move — tactics decide most games.',
  losesMaterial: 'Calculate the opponent\'s forcing replies (checks and captures) before you commit.',
};

const HINTS = {
  missedMate: 'There is a checkmate in this position.',
  missedFork: 'Look for a move that attacks two pieces at once.',
  missedCapture: 'Something of your opponent\'s is not defended well enough.',
  missedTactic: 'There is a tactic that wins material.',
  hangsPiece: 'Your move in the game left a piece en prise. Keep everything protected.',
  allowsMate: 'Your king is in danger — the game move allowed checkmate.',
  allowsFork: 'The game move allowed a fork. Where can the opponent\'s pieces jump to?',
  losesMaterial: 'The game move lost material to a forcing sequence.',
};

function familyOf(name) {
  return (name || 'Unknown').split(':')[0].trim();
}

function sparkline(values) {
  const w = 300;
  const hgt = 70;
  if (values.length < 2) return h('div.small.muted', 'Review more games to see a trend.');
  const min = Math.min(...values, 50);
  const max = Math.max(...values, 100);
  const x = (i) => (i / (values.length - 1)) * (w - 8) + 4;
  const y = (v) => hgt - 6 - ((v - min) / (max - min || 1)) * (hgt - 12);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const el = h('div', { html: `<svg class="spark" viewBox="0 0 ${w} ${hgt}" preserveAspectRatio="none">`
    + `<polyline points="${pts}" fill="none" stroke="#81b64c" stroke-width="2.5" stroke-linejoin="round"/>`
    + values.map((v, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3" fill="#81b64c"><title>${v}</title></circle>`).join('')
    + '</svg>' });
  return el;
}

export async function learnView(root) {
  const [index, puzzles] = await Promise.all([api.reviews(), api.puzzles()]);
  const mine = index.filter((r) => r.myColor);

  if (index.length === 0) {
    root.append(h('div.card.empty', h('div.big', '📚'), h('div', 'Review a few games first — this page collects the patterns in your mistakes.'),
      h('div', { style: { marginTop: '12px' } }, h('a.btn.primary', { href: '#/import' }, 'Import games'))));
    return null;
  }

  const stack = h('div.stack');
  root.append(stack);

  // ---------- stats ----------
  const accs = mine.map((r) => r.accuracy[r.myColor]).filter((x) => x != null);
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const wins = mine.filter((r) => r.myScore === 1).length;
  const draws = mine.filter((r) => r.myScore === 0.5).length;
  const losses = mine.filter((r) => r.myScore === 0).length;
  const per = (k) => (mine.length ? (mine.reduce((a, r) => a + (r.myCounts?.[k] || 0), 0) / mine.length) : 0);
  const now = Date.now();
  const due = puzzles.filter((p) => !p.progress || p.progress.due <= now);
  stack.append(h('div.stats',
    h('div.stat', h('div.l', 'Games reviewed'), h('div.v', mine.length), h('div.small.muted', `${wins}W · ${draws}D · ${losses}L`)),
    h('div.stat', h('div.l', 'Average accuracy'), h('div.v', avg(accs) != null ? avg(accs).toFixed(1) : '–')),
    h('div.stat', h('div.l', 'Blunders per game'), h('div.v', per('blunder').toFixed(1))),
    h('div.stat', h('div.l', 'Mistakes + misses per game'), h('div.v', (per('mistake') + per('miss')).toFixed(1))),
    h('div.stat', h('div.l', 'Positions to practise'), h('div.v', due.length), h('div.small.muted', `${puzzles.length} in total`))));

  if (mine.length === 0) {
    stack.append(h('div.card.feedback.info', 'Your side is unknown for these games. Set your chess.com username in Settings (or pick "I was White/Black" in a review) so the insights can focus on your moves.'));
  }

  // ---------- practice ----------
  const practice = h('div.card');
  stack.append(practice);
  renderPracticeIntro();

  function renderPracticeIntro() {
    practice.replaceChildren(
      h('div.row', h('h2', { style: { margin: 0 } }, '🎯 Practise your mistakes'), h('div.spacer'),
        h('button.btn.primary', { disabled: puzzles.length === 0, onclick: () => startPractice() }, due.length ? `Start (${due.length} due)` : 'Practise anyway')),
      h('p.muted.small', puzzles.length
        ? 'Each position is a moment from your own games where you made a mistake, blunder or miss. Find the better move. Positions you solve come back later (spaced repetition); ones you miss come back sooner.'
        : 'No mistakes from your side yet. Review games where your side is known to build your practice set.'));
  }

  function startPractice() {
    const order = [...puzzles].sort((a, b) => {
      const da = a.progress ? a.progress.due : 0;
      const db = b.progress ? b.progress.due : 0;
      return da - db;
    });
    let idx = 0;
    const board = new Board({ onMove: (uci) => attempt(uci), evalBar: false });
    board.wrap.style.width = 'min(520px, calc(100vw - 80px))';
    board.wrap.style.height = 'min(520px, calc(100vw - 80px))';
    const info = h('div.stack.puzzle-info');
    practice.replaceChildren(h('div.row', { style: { alignItems: 'flex-start', gap: '20px' } }, board.el, h('div', { style: { flex: 1, minWidth: '260px' } }, info)));
    let cur = null;

    function show() {
      if (idx >= order.length) {
        practice.replaceChildren(h('div.empty', h('div.big', '🏁'), h('div', 'You went through every position. Great work!'),
          h('div', { style: { marginTop: '12px' } }, h('button.btn', { onclick: () => location.reload() }, 'Done'))));
        return;
      }
      const p = order[idx];
      cur = { p, attempts: 0, solved: false, revealed: false, busy: false, hint: false };
      board.setOrientation(p.color);
      board.set({ fen: p.fen, onlyColor: p.color });
      renderInfo();
    }

    function renderInfo(feedback) {
      const p = cur.p;
      const color = p.color === 'w' ? 'White' : 'Black';
      info.replaceChildren(...[
        h('div.small.muted', `Position ${idx + 1} of ${order.length} · vs ${p.opponent} · ${fmtDate(p.date)}`),
        h('h3', { style: { margin: 0 } }, `${color} to move — find a better move`),
        h('div.row', clsIcon(p.classification), h('span', `In the game you played ${p.played.san} (${CLASSIFICATIONS[p.classification].label.toLowerCase()}).`)),
        p.progress ? h('div.small.muted', `Previous attempts: ${p.progress.attempts}, solved ${p.progress.solved}`) : null,
        cur.hint && p.tags[0] ? h('div.feedback.info', `💡 ${HINTS[p.tags[0]]}`) : null,
        feedback || null,
        cur.revealed || cur.solved ? h('div.feedback.info', p.explanation) : null,
        h('div.actions.row',
          !cur.solved && !cur.hint && p.tags[0] ? h('button.btn.small', { onclick: () => { cur.hint = true; renderInfo(feedback); } }, '💡 Hint') : null,
          !cur.solved && !cur.revealed ? h('button.btn.small', { onclick: () => reveal() }, 'Show solution') : null,
          h('button.btn.small', { onclick: () => openReview(p.reviewId) }, 'Open game'),
          h('div.spacer'),
          h(`button.btn.small${cur.solved || cur.revealed ? '.primary' : ''}`, { onclick: () => next() }, cur.solved || cur.revealed ? 'Next ▶' : 'Skip'))].filter(Boolean));
    }

    function reveal() {
      cur.revealed = true;
      if (cur.attempts === 0) api.puzzleResult(cur.p.id, false).catch(() => {});
      board.set({ fen: cur.p.fen, shapes: [arrow(cur.p.lines[0].uci[0])], interactive: false });
      renderInfo(h('div.feedback.bad', `The best move was ${cur.p.lines[0].san[0]}.`));
    }

    function next() {
      // Skipping without trying records nothing.
      idx++;
      show();
    }

    async function attempt(uci) {
      if (cur.busy || cur.solved) return;
      cur.busy = true;
      const p = cur.p;
      const chess = new Chess(p.fen);
      const mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      board.set({ fen: chess.fen(), lastMove: mv.lan, interactive: false });
      renderInfo(h('div.feedback.info', 'Checking…'));
      try {
        const res = await judgeMove({ fen: p.fen, uci, lines: p.lines, mistakeUci: p.played.uci, originalLoss: p.winPctLoss });
        cur.attempts++;
        if (res.ok) {
          cur.solved = true;
          if (!cur.revealed) api.puzzleResult(p.id, cur.attempts === 1).catch(() => {});
          renderInfo(h('div.feedback.ok', res.best.uci[0] === uci
            ? `✅ Correct! ${res.san} is the best move.`
            : `✅ ${res.san} works (${formatEvalFor(res.eval, p.color)}). The engine's top choice was ${res.best.san[0]}.`));
        } else {
          if (cur.attempts === 1 && !cur.revealed) api.puzzleResult(p.id, false).catch(() => {});
          board.set({ fen: p.fen, onlyColor: p.color });
          renderInfo(h('div.feedback.bad', res.same
            ? `${res.san} is what you played in the game. Try something else!`
            : res.closer
              ? `Closer — ${res.san} (${formatEvalFor(res.eval, p.color)}) is better than the game move, but there is something stronger. Try again.`
              : `❌ ${res.san} is not it (${formatEvalFor(res.eval, p.color)}). Try again.`));
        }
      } catch (err) {
        toast(err.message, true);
        board.set({ fen: p.fen, onlyColor: p.color });
        renderInfo();
      } finally {
        cur.busy = false;
      }
    }

    show();
  }

  // ---------- patterns ----------
  const tagTotals = {};
  for (const r of mine) for (const [t, n] of Object.entries(r.myTags || {})) tagTotals[t] = (tagTotals[t] || 0) + n;
  const tagList = Object.entries(tagTotals).sort((a, b) => b[1] - a[1]);
  const maxTag = tagList[0]?.[1] || 1;
  const patterns = h('div.card',
    h('h2', 'Your recurring mistakes'),
    tagList.length
      ? h('div.bars', ...tagList.map(([t, n]) => h('div.bar-row',
        h('div.top', h('strong', TAG_LABELS[t] || t), h('span.muted', `${n}× · ${(n / mine.length).toFixed(1)} per game`)),
        h('div.track', h('div.fill', { style: { width: `${(n / maxTag) * 100}%` } })),
        h('div.desc', LESSONS[t] || ''))))
      : h('div.muted', 'No tactical patterns detected in your errors yet.'));

  const phaseAvg = (ph) => avg(mine.map((r) => r.myPhases?.[ph]).filter((x) => x != null));
  const trend = mine.slice().reverse().slice(-30).map((r) => r.accuracy[r.myColor]).filter((x) => x != null);
  const phasesCard = h('div.card',
    h('h2', 'Accuracy'),
    sparkline(trend),
    h('div.small.muted', { style: { margin: '6px 0 12px' } }, `Last ${trend.length} reviewed games, oldest to newest`),
    h('div.phase-row', ...['opening', 'middlegame', 'endgame'].map((ph) =>
      h('div.phase', h('div.muted', ph[0].toUpperCase() + ph.slice(1)), h('div.v', phaseAvg(ph) != null ? phaseAvg(ph).toFixed(1) : '–')))),
    (() => {
      const vals = ['opening', 'middlegame', 'endgame'].map((ph) => [ph, phaseAvg(ph)]).filter(([, v]) => v != null);
      if (vals.length < 2) return null;
      const weakest = vals.sort((a, b) => a[1] - b[1])[0];
      return h('div.small', { style: { marginTop: '10px' } }, `Your weakest phase is the ${weakest[0]}. `,
        weakest[0] === 'endgame' ? 'Endgame technique pays off quickly: practise king activity and basic rook endings.'
          : weakest[0] === 'opening' ? 'Stick to a small repertoire and learn the ideas behind its first 8–10 moves.'
            : 'Most games are decided in the middlegame: before each move, check for checks, captures and threats.');
    })());
  stack.append(h('div.grid-2', patterns, phasesCard));

  // ---------- openings & time controls ----------
  const groups = (keyFn) => {
    const m = new Map();
    for (const r of mine) {
      const k = keyFn(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
  };
  const groupTable = (title, rows, label) => h('div.card', h('h2', title), h('table.simple',
    h('thead', h('tr', h('th', label), h('th', 'Games'), h('th', 'Score'), h('th', 'Accuracy'))),
    h('tbody', ...rows.slice(0, 12).map(([k, rs]) => {
      const scored = rs.filter((r) => r.myScore != null);
      const score = scored.length ? (scored.reduce((a, r) => a + r.myScore, 0) / scored.length) * 100 : null;
      const a = avg(rs.map((r) => r.accuracy[r.myColor]).filter((x) => x != null));
      return h('tr', h('td', k), h('td', rs.length), h('td', score != null ? `${score.toFixed(0)}%` : '–'), h('td', a != null ? a.toFixed(1) : '–'));
    }))));
  if (mine.length) {
    stack.append(h('div.grid-2',
      groupTable('Openings', groups((r) => `${r.myColor === 'w' ? '♔' : '♚'} ${familyOf(r.opening?.name)}`), 'Opening (your colour)'),
      groupTable('Time controls', groups((r) => r.timeClass || r.timeControl || 'unknown'), 'Type')));
  }

  // ---------- history ----------
  const history = h('div.card', h('h2', 'Reviewed games'), h('table.games',
    h('thead', h('tr', h('th', 'Date'), h('th', 'Players'), h('th', 'Result'), h('th', 'Accuracy'), h('th', 'Errors'), h('th', ''))),
    h('tbody', ...index.map((r) => {
      const my = r.myColor;
      const res = my ? (r.myScore === 1 ? 'win' : r.myScore === 0 ? 'loss' : r.myScore === 0.5 ? 'draw' : null) : null;
      const player = (c) => h('div', { class: my === c ? 'me' : '' }, h(`span.pip.${c}`), `${r.players[c].name} `, h('span.muted', r.players[c].rating ? `(${r.players[c].rating})` : ''));
      const errs = my && r.myCounts ? ['blunder', 'mistake', 'miss', 'inaccuracy'].filter((k) => r.myCounts[k])
        .map((k) => h('span', { style: { marginRight: '8px', whiteSpace: 'nowrap' } }, clsIcon(k), ` ${r.myCounts[k]}`)) : [];
      const row = h('tr',
        h('td.small', fmtDate(r.endTime || r.date)),
        h('td.players', player('w'), player('b')),
        h('td', my ? resultBadge(res) : h('span.small', r.result)),
        h('td', my ? h('strong', r.accuracy[my] ?? '–') : h('span.small', `${r.accuracy.w ?? '–'} / ${r.accuracy.b ?? '–'}`)),
        h('td', { style: { display: 'flex', gap: '2px', flexWrap: 'wrap' } }, errs),
        h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
          h('button.btn.small', { onclick: () => openReview(r.id) }, 'Open'), ' ',
          h('button.btn.small.danger', {
            title: 'Delete this review',
            onclick: async () => {
              if (!confirm('Delete this review?')) return;
              await api.deleteReview(r.id);
              row.remove();
              toast('Review deleted.');
            },
          }, '🗑')));
      return row;
    }))));
  stack.append(history);
  return null;
}
