// Import view: pick games from chess.com (or paste a PGN) and send them for review.
import { api } from '../api.js';
import { h, toast, fmtDate, resultBadge } from '../ui.js';
import { state, openReview, refreshStatus } from '../app.js';

/** Runs one review with a progress overlay. Resolves with the review id, or null if cancelled. */
export async function runReview({ pgn, meta, preset, title }) {
  const ac = new AbortController();
  const bar = h('div');
  const label = h('div.muted.small', 'Starting the engine…');
  const overlay = h('div.overlay',
    h('div.card',
      h('div.spinner'),
      h('h3', title || 'Analyzing your game'),
      h('div.progress-wrap', h('div.progress', bar)),
      h('div', { style: { marginTop: '10px' } }, label),
      h('div', { style: { marginTop: '16px' } }, h('button.btn', { onclick: () => ac.abort() }, 'Cancel'))));
  document.body.append(overlay);
  const started = Date.now();
  try {
    return await api.runReview({ pgn, preset, meta }, (ev) => {
      if (ev.type === 'progress') {
        bar.style.width = `${(ev.done / ev.total) * 100}%`;
        const elapsed = (Date.now() - started) / 1000;
        const left = ev.done > 2 ? Math.round((elapsed / ev.done) * (ev.total - ev.done)) : null;
        label.textContent = `Position ${ev.done} of ${ev.total}${left != null ? ` · about ${left}s left` : ''}`;
      }
    }, ac.signal);
  } catch (err) {
    if (err.name === 'AbortError') return null;
    throw err;
  } finally {
    overlay.remove();
  }
}

export function metaFromChesscom(g) {
  return {
    id: g.id,
    source: 'chesscom',
    url: g.url,
    myColor: g.myColor,
    timeClass: g.timeClass,
    chesscomAccuracy: g.accuracies,
    endTime: g.endTime,
  };
}

export async function importView(root) {
  const status = state.status || await refreshStatus();
  const settings = status?.settings || {};
  let preset = settings.preset || 'standard';
  let games = [];
  let username = settings.username || '';

  const userInput = h('input', { type: 'text', placeholder: 'chess.com username', value: username, style: { minWidth: '220px' } });
  const monthSelect = h('select', { disabled: true }, h('option', 'Month'));
  const filterSelect = h('select', {},
    h('option', { value: 'all' }, 'All time controls'),
    h('option', { value: 'bullet' }, 'Bullet'),
    h('option', { value: 'blitz' }, 'Blitz'),
    h('option', { value: 'rapid' }, 'Rapid'),
    h('option', { value: 'daily' }, 'Daily'));
  const presetSelect = h('select', { title: 'Analysis depth' },
    ...Object.entries(status?.presets || { standard: { label: 'Standard', depth: 16 } }).map(([k, p]) =>
      h('option', { value: k, selected: k === preset }, `${p.label} (depth ${p.depth})`)));
  presetSelect.addEventListener('change', () => {
    preset = presetSelect.value;
    api.saveSettings({ preset }).catch(() => {});
  });
  const list = h('div', h('div.empty', h('div.big', '♟'), h('div', 'Enter your chess.com username to load your games.')));
  const batchBtn = h('button.btn.small', { disabled: true, onclick: () => batchReview() }, 'Review all unreviewed');

  async function loadMonths() {
    username = userInput.value.trim();
    if (!username) return;
    list.replaceChildren(h('div.empty', h('div.spinner'), 'Loading games from chess.com…'));
    try {
      const months = await api.months(username);
      api.saveSettings({ username }).catch(() => {});
      if (months.length === 0) {
        list.replaceChildren(h('div.empty', 'No games found for this player.'));
        return;
      }
      monthSelect.replaceChildren(...months.map((m) => h('option', { value: `${m.year}/${m.month}` },
        new Date(+m.year, +m.month - 1, 1).toLocaleDateString(undefined, { year: 'numeric', month: 'long' }))));
      monthSelect.disabled = false;
      await loadGames();
    } catch (err) {
      list.replaceChildren(h('div.empty', h('div.big', '⚠️'), err.message));
    }
  }

  async function loadGames() {
    const [year, month] = monthSelect.value.split('/');
    list.replaceChildren(h('div.empty', h('div.spinner'), 'Loading…'));
    try {
      games = await api.games(username, year, month);
      renderGames();
    } catch (err) {
      list.replaceChildren(h('div.empty', h('div.big', '⚠️'), err.message));
    }
  }

  function visibleGames() {
    const f = filterSelect.value;
    return games.filter((g) => f === 'all' || g.timeClass === f);
  }

  function renderGames() {
    const shown = visibleGames();
    batchBtn.disabled = !shown.some((g) => g.reviewed == null);
    if (shown.length === 0) {
      list.replaceChildren(h('div.empty', 'No games in this month for this filter.'));
      return;
    }
    const rows = shown.map((g) => {
      const my = g.myColor;
      const res = my ? (g[my === 'w' ? 'white' : 'black'].result === 'win' ? 'win'
        : ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'].includes(g[my === 'w' ? 'white' : 'black'].result) ? 'draw' : 'loss') : null;
      const player = (side, c) => h('div', { class: my === c ? 'me' : '' },
        h(`span.pip.${c}`), `${side.name} `, h('span.muted', `(${side.rating ?? '?'})`));
      const reviewedAcc = g.reviewed && my ? g.reviewed[my] : null;
      return h('tr',
        h('td', h('div.small', fmtDate(g.endTime)), h('div.tc', `${g.timeClass} · ${g.timeControl}`)),
        h('td.players', player(g.white, 'w'), player(g.black, 'b')),
        h('td', resultBadge(res)),
        h('td.small.muted', { style: { maxWidth: '240px' } }, g.opening || ''),
        h('td', g.accuracies && my ? h('span.acc-pill', { title: 'Accuracy reported by chess.com' }, `cc ${g.accuracies[my === 'w' ? 'white' : 'black']?.toFixed?.(1) ?? '–'}`) : ''),
        h('td', { style: { textAlign: 'right' } },
          g.reviewed
            ? h('button.btn.small', { onclick: () => openReview(g.id), title: 'Open the saved review' }, `Open${reviewedAcc != null ? ` · ${reviewedAcc}` : ''}`)
            : h('button.btn.small.primary', { onclick: () => reviewGame(g) }, 'Review')));
    });
    list.replaceChildren(h('table.games',
      h('thead', h('tr', h('th', 'Date'), h('th', 'Players'), h('th', 'Result'), h('th', 'Opening'), h('th', ''), h('th', ''))),
      h('tbody', rows)));
  }

  async function reviewGame(g) {
    try {
      const id = await runReview({ pgn: g.pgn, preset, meta: metaFromChesscom(g), title: `${g.white.name} vs ${g.black.name}` });
      if (id) openReview(id);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function batchReview() {
    const todo = visibleGames().filter((g) => g.reviewed == null);
    for (let i = 0; i < todo.length; i++) {
      const g = todo[i];
      try {
        const id = await runReview({ pgn: g.pgn, preset, meta: metaFromChesscom(g), title: `Game ${i + 1} of ${todo.length}: ${g.white.name} vs ${g.black.name}` });
        if (!id) break;
        g.reviewed = true;
      } catch (err) {
        toast(err.message, true);
      }
    }
    await loadGames();
  }

  userInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadMonths(); });
  monthSelect.addEventListener('change', loadGames);
  filterSelect.addEventListener('change', renderGames);

  const pgnArea = h('textarea', { placeholder: '[Event "..."]\n\n1. e4 e5 2. Nf3 Nc6 ...' });
  const sideSelect = h('select', {},
    h('option', { value: '' }, 'I played… (auto)'),
    h('option', { value: 'w' }, 'I was White'),
    h('option', { value: 'b' }, 'I was Black'));

  async function reviewPgn() {
    const pgn = pgnArea.value.trim();
    if (!pgn) {
      toast('Paste a PGN first.', true);
      return;
    }
    try {
      const id = await runReview({ pgn, preset, meta: { source: 'pgn', myColor: sideSelect.value || null } });
      if (id) openReview(id);
    } catch (err) {
      toast(err.message, true);
    }
  }

  root.append(h('div.grid-2',
    h('div.card.stack',
      h('div.row', h('h2', { style: { margin: 0 } }, 'Your chess.com games'), h('div.spacer'), batchBtn),
      h('div.row', userInput, h('button.btn.primary', { onclick: loadMonths }, 'Load games'), monthSelect, filterSelect),
      list),
    h('div.stack',
      h('div.card.stack',
        h('h3', 'Analysis'),
        h('label.field', 'Engine depth', presetSelect),
        h('div.small.muted', 'Stockfish runs on this computer. Deeper analysis is more precise but slower; Standard takes about a minute for a typical game.')),
      h('div.card.stack',
        h('h3', 'Paste a PGN'),
        pgnArea,
        h('div.row', sideSelect, h('div.spacer'), h('button.btn.primary', { onclick: reviewPgn }, 'Review game'))))));

  if (username) loadMonths();
}
