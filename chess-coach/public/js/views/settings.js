// Settings view: username, default analysis depth, AI coach model, and engine information.
import { api } from '../api.js';
import { h, toast } from '../ui.js';
import { refreshStatus } from '../app.js';

export async function settingsView(root) {
  const s = await refreshStatus();
  if (!s) return null;
  const user = h('input', { type: 'text', value: s.settings.username || '', placeholder: 'chess.com username' });
  const preset = h('select', ...Object.entries(s.presets).map(([k, p]) =>
    h('option', { value: k, selected: (s.settings.preset || 'standard') === k }, `${p.label} — depth ${p.depth}`)));
  const model = h('select', { disabled: !s.ollama.available || s.ollama.models.length === 0 },
    ...(s.ollama.models.length ? s.ollama.models : ['(no models)']).map((m) => h('option', { value: m, selected: m === s.ollama.model }, m)));

  async function save() {
    try {
      await api.saveSettings({
        username: user.value.trim(),
        preset: preset.value,
        ...(s.ollama.models.length ? { ollamaModel: model.value } : {}),
      });
      await refreshStatus();
      toast('Settings saved.');
    } catch (err) {
      toast(err.message, true);
    }
  }

  const engine = s.engine;
  root.append(h('div.grid-2',
    h('div.card.stack',
      h('h2', 'Settings'),
      h('label.field', 'Your chess.com username (used to know which side you played)', user),
      h('label.field', 'Default analysis depth', preset),
      h('label.field', 'AI coach model (Ollama)', model),
      h('div', h('button.btn.primary', { onclick: save }, 'Save'))),
    h('div.stack',
      h('div.card.stack',
        h('h3', '♜ Chess engine'),
        h('div', engine?.name ? `${engine.name} · ${engine.threads} threads · ${engine.hash} MB hash` : 'Starting…'),
        h('div.small.muted', engine?.kind === 'native'
          ? 'Using the native Stockfish installed on this computer — the fastest option.'
          : 'Using Stockfish compiled to WebAssembly (from npm), running in Node on this computer. For roughly 2–3× faster analysis, install native Stockfish (e.g. "brew install stockfish", "sudo apt install stockfish", or the Windows download from stockfishchess.org) and set STOCKFISH_PATH if it is not on your PATH, then restart.')),
      h('div.card.stack',
        h('h3', '✨ AI coach (optional)'),
        s.ollama.available
          ? h('div', s.ollama.models.length ? `Ollama is running with ${s.ollama.models.length} model(s).` : 'Ollama is running but has no models. Run: ollama pull llama3.1')
          : h('div', 'Ollama is not running. The coach still explains every move using the engine; the AI adds friendlier, longer explanations.'),
        h('div.small.muted', 'Install Ollama from ollama.com, then run "ollama pull llama3.1" (or qwen2.5, gemma2, mistral…). The AI only rewords facts checked by the engine; it does not calculate moves itself.')))));
  return null;
}
