# ♞ Chess Coach

A local Game Review app: it imports your games from chess.com, analyses every move with
Stockfish **running on your own computer**, classifies moves the way chess.com's Game Review
does (Brilliant, Great, Best, Excellent, Good, Book, Inaccuracy, Mistake, Miss, Blunder), explains
*why* each mistake was a mistake, and turns your mistakes into practice positions.

Nothing leaves your machine except the requests that download your games from chess.com's public API.

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
cd chess-coach
npm install
npm start          # opens http://localhost:3737 in your browser
```

Type your chess.com username on the **Import** page, pick a month, and press **Review** on a game.

`npm run serve` starts the server without opening a browser.

### Faster analysis with native Stockfish (recommended)

Out of the box the app runs Stockfish 19 compiled to WebAssembly (installed by `npm install`), which
needs no setup. A native Stockfish is about 2–3× faster:

| System  | Install |
|---------|---------|
| macOS   | `brew install stockfish` |
| Ubuntu / Debian | `sudo apt install stockfish` |
| Windows | Download from [stockfishchess.org](https://stockfishchess.org/download/) |

The app finds `stockfish` on your `PATH` (and in `/usr/games`, `/usr/local/bin`, `/opt/homebrew/bin`).
Otherwise point to it: `STOCKFISH_PATH=/path/to/stockfish npm start`
(on Windows PowerShell: `$env:STOCKFISH_PATH="C:\path\stockfish.exe"; npm start`).

### Optional: AI coach with a local language model

Install [Ollama](https://ollama.com), then pull any chat model, for example:

```bash
ollama pull llama3.1      # or qwen2.5, gemma2, mistral, ...
```

Restart the app (or wait 30 s) and an **✨ Explain (AI)** button appears next to each move and on the
game summary. The model only rewords facts the engine has verified (best move, lines, detected
tactics); it is told never to invent moves. Choose the model on the **Settings** page.

## What you get

**Review page** (chess.com-style)
- Board with evaluation bar, classification badge on the moved piece and an arrow for the best move.
- Coach bubble for every move: what it was, why it was good or bad, and what was better, e.g.
  *"This leaves your rook on c1 hanging: 34...Qxc1+ 35.Kh2 Rxf7…"*, *"You missed the fork Nd5…"*,
  *"This allows checkmate in 2…"*.
- **🎯 Retry**: replay any inaccuracy/mistake/blunder and find a better move yourself (the engine
  checks your answer; it stays hidden while you think).
- **Show best / Show threat** play the engine line on the board; you can also make any move to explore
  a variation, with live engine lines.
- Evaluation graph (click to jump), move list with icons and time spent per move, clocks.
- Summary: accuracy (with chess.com's own figure for comparison when available), counts per
  classification, accuracy by game phase, key takeaways.
- Keyboard: ← → to step, Home/End, F to flip.

**Learn page**
- Your recurring mistake patterns across all reviewed games (hanging pieces, allowed forks, missed
  tactics, missed mates…) with a concrete habit for each.
- Accuracy trend, accuracy by phase, results and accuracy by opening and by time control.
- **Practise your mistakes**: every mistake, blunder and miss you made becomes a puzzle from your own
  games, scheduled with spaced repetition (solved positions come back after 1, 3, 7, 21, 60 days).

## How the analysis works

- Every position is analysed with Stockfish (MultiPV 2) at the chosen depth: Fast 12, Standard 16,
  Deep 20. The engine is given the full move history so it sees repetitions.
- Evaluations are converted to winning chances (the Lichess model). A move's *loss* is how much
  winning chance it gave away compared with the engine's best move.
- Classification by loss in winning-chance points: Best (engine's move), Excellent ≤ 2, Good ≤ 5,
  Inaccuracy ≤ 10, Mistake ≤ 20, Blunder > 20.
  - **Book**: the position is in the opening book (Lichess chess-openings, ~3,800 named lines).
  - **Forced**: the only legal move.
  - **Brilliant**: the best (or nearly best) move *and* it newly puts a piece (knight or more) en prise
    — a real sacrifice — while not already completely winning.
  - **Great**: the only good move (every alternative is at least 10 points worse), excluding obvious
    moves such as recaptures, even trades or saving an attacked piece.
  - **Miss**: a mistake or blunder right after your opponent's mistake/blunder, which lets their error
    go unpunished.
- Accuracy per move and per game follows the Lichess formulas (game accuracy is the mean of a
  volatility-weighted mean and a harmonic mean). Chess.com's own formula is not public, so numbers
  differ slightly from chess.com's.
- Explanations come from static checks verified against the engine's lines: static exchange
  evaluation (hanging pieces), forks, the material outcome of the refutation and of the best line,
  and mate scores.

## Data and settings

Everything is stored as JSON in `chess-coach/data/user/` (reviews, practice progress, settings,
cached chess.com months). Delete that folder to start over.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3737` | Web server port |
| `HOST` | `127.0.0.1` | Interface to listen on (local only by default) |
| `STOCKFISH_PATH` | auto | Path to a native Stockfish binary |
| `ENGINE=wasm` | – | Force the WebAssembly engine |
| `ENGINE_THREADS` | CPU cores − 1 | Threads for game reviews |
| `ENGINE_HASH` | `256` | Hash size in MB |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama server |
| `CHESS_COACH_DATA` | `data/user` | Where reviews and progress are stored |

## Tests

```bash
npm test
```

Covers the scoring formulas, tactic detection, the review pipeline on known games (e.g. Legal's
mate is Brilliant, the Scholar's-mate defence blunder "allows checkmate"), the HTTP API (including
cross-site request protection) and the AI coach against a stand-in Ollama server.

## Credits and licences

- [Stockfish](https://stockfishchess.org) (GPL-3.0) via [stockfish.js](https://github.com/nmrugg/stockfish.js) (GPL-3.0)
- [chessground](https://github.com/lichess-org/chessground) board (GPL-3.0)
- [chess.js](https://github.com/jhlywa/chess.js) (BSD-2-Clause)
- Opening names: [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings) (CC0), in `data/openings/`
- Piece set: cburnett by Colin M.L. Burnett (GPL / CC BY-SA), shipped with chessground
- Accuracy and win-chance formulas: Lichess

Stockfish and chessground are GPL-3.0, so if you distribute this app together with them, the
combined work must be distributed under the GPL-3.0.

Chess Coach is an independent project and is not affiliated with chess.com. It uses chess.com's
public Published-Data API.
