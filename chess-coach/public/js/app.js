// App shell: hash router, shared state and the engine/coach status chips.
import { api } from './api.js';
import { h, toast } from './ui.js';
import { importView } from './views/import.js';
import { reviewView } from './views/review.js';
import { learnView } from './views/learn.js';
import { settingsView } from './views/settings.js';

export const state = {
  status: null,
  lastReviewId: sessionStorage.getItem('lastReviewId'),
};

export async function refreshStatus() {
  try {
    state.status = await api.status();
  } catch (err) {
    state.status = null;
    toast(`Cannot reach the Chess Coach server: ${err.message}`, true);
  }
  const el = document.getElementById('status');
  const s = state.status;
  if (!s) {
    el.replaceChildren(h('span.chip.off', 'Server offline'));
    return state.status;
  }
  const engine = s.engine?.name
    || (s.engineCandidates[0]?.kind === 'native' ? 'Stockfish (native)' : 'Stockfish (WASM)');
  el.replaceChildren(
    h('span.chip.ok', { title: s.engineCandidates.map((c) => `${c.kind}: ${c.command}`).join('\n') }, engine),
    h(`span.chip.${s.ollama.available && s.ollama.model ? 'ok' : 'off'}`, {
      title: s.ollama.available ? `Models: ${s.ollama.models.join(', ') || 'none'}` : 'Install Ollama for AI explanations (optional)',
    }, s.ollama.available && s.ollama.model ? `AI coach: ${s.ollama.model}` : 'AI coach off'),
  );
  return s;
}

const routes = {
  import: importView,
  review: reviewView,
  learn: learnView,
  settings: settingsView,
};

let cleanup = null;

async function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'import';
  const [name, ...rest] = hash.split('/');
  const view = routes[name] || importView;
  for (const a of document.querySelectorAll('[data-nav]')) a.classList.toggle('active', a.dataset.nav === (routes[name] ? name : 'import'));
  if (cleanup) {
    try { cleanup(); } catch { /* ignore */ }
    cleanup = null;
  }
  const root = document.getElementById('view');
  root.replaceChildren();
  try {
    cleanup = (await view(root, rest.map(decodeURIComponent))) || null;
  } catch (err) {
    console.error(err);
    root.replaceChildren(h('div.card.empty', h('div.big', '⚠️'), h('div', err.message)));
  }
}

export function openReview(id) {
  state.lastReviewId = id;
  sessionStorage.setItem('lastReviewId', id);
  location.hash = `#/review/${encodeURIComponent(id)}`;
}

window.addEventListener('hashchange', route);
refreshStatus().then(route);
// Keep the status chips fresh (the engine starts in the background; Ollama may be started later).
setInterval(refreshStatus, 30000);
