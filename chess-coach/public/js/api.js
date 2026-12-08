// Thin wrappers around the local server's API.

async function request(method, url, body, signal) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  status: () => request('GET', '/api/status'),
  saveSettings: (patch) => request('POST', '/api/settings', patch),
  months: (user) => request('GET', `/api/chesscom/${encodeURIComponent(user)}/months`),
  games: (user, year, month) => request('GET', `/api/chesscom/${encodeURIComponent(user)}/${year}/${month}`),
  reviews: () => request('GET', '/api/reviews'),
  review: (id) => request('GET', `/api/reviews/${encodeURIComponent(id)}`),
  deleteReview: (id) => request('DELETE', `/api/reviews/${encodeURIComponent(id)}`),
  setColor: (id, color) => request('POST', `/api/reviews/${encodeURIComponent(id)}/color`, { color }),
  puzzles: () => request('GET', '/api/puzzles'),
  puzzleResult: (id, solved) => request('POST', `/api/puzzles/${encodeURIComponent(id)}/result`, { solved }),
  analyze: (body, signal) => request('POST', '/api/analyze', body, signal),

  /** Starts a review; calls onEvent for each NDJSON event. Resolves with the review id. */
  async runReview({ pgn, preset, meta }, onEvent, signal) {
    const res = await fetch('/api/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pgn, preset, meta }),
      signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Review failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let id = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'error') throw new Error(ev.message);
        if (ev.type === 'done') id = ev.id;
        onEvent?.(ev);
      }
    }
    if (!id) throw new Error('The review stopped before it finished.');
    return id;
  },

  /** Streams coach text from the local LLM. */
  async coach(body, onText, signal) {
    const res = await fetch('/api/coach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Coach failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      onText(text);
    }
    return text;
  },
};
