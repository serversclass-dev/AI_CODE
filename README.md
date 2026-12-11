# Forge Studio — Node.js Edition

Full port of the Python Flask AI coding agent to Node.js + Express.

## What's new vs Python version

- **Real PTY terminals via WebSocket** — no more OS popup windows
- **Multi-terminal tabs** — open up to 9 terminals, all in the browser
- **AI opens terminals dynamically** — when AI uses `<trm>` tags, a new tab animates into existence
- **Terminal tab animations** — born with spring animation, flashes when AI is using it
- **Single process** — no Flask + SocketIO complexity, just Node.js

## Project structure

```
code-ai-node/
├── core/
│   ├── config.js           ← All settings, paths, OS detection
│   ├── mindstudioClient.js ← MindStudio API (token, thread, chat, CDN)
│   ├── workspaceTree.js    ← File tree for UI + AI context injection
│   ├── workspaceActions.js ← Sandboxed file CRUD + fuzzy edit
│   ├── ptyManager.js       ← node-pty multi-terminal manager
│   └── orchestrator.js     ← Turn pipeline, all chaining logic
├── web/
│   ├── history.js          ← Multi-session chat history (JSON file)
│   └── state.js            ← In-memory app state, job registry
├── public/
│   ├── index.html          ← App shell
│   ├── style.css           ← Full styling, dark/light, terminal tabs
│   └── app.js              ← All frontend logic, WS PTY, Monaco
├── workspace/              ← AI's sandboxed workspace (auto-created)
├── uploads/                ← Temp upload staging (auto-created)
├── term_logs/              ← AI-readable terminal logs (auto-created)
├── package.json
└── server.js               ← Express + WS server, all API routes
```

## Setup

### 1. Copy system prompt files from the Python version

```bash
cp "../code ai/main_sysem.txt" .
cp "../code ai/terminal_access_system.txt" .
cp "../code ai/image_gen_system.txt" .
cp "../code ai/front.txt" .
```

### 2. Install dependencies

```bash
cd code-ai-node
npm install
```

> **Windows note:** `node-pty` requires build tools.
> Run: `npm install --global windows-build-tools` (as admin) if install fails.

### 3. Start

```bash
npm start
```

App opens at **http://127.0.0.1:5005**

## How multi-terminal works

The AI uses `<trm>cmd</trm>` XML tags in its responses.
Each terminal ID (1-9) maps to a real PTY process started at the workspace root.

When the AI uses a new terminal ID:
1. A new tab animates into the terminal bar with a spring animation
2. The terminal view slides in
3. The tab pulses gold to show AI activity
4. Output streams live via WebSocket to the browser xterm.js instance

The user can also click **+ Term** to open terminals manually.

## Key differences from Python version

| Feature | Python | Node.js |
|---------|--------|---------|
| Terminal backend | OS popup windows | WebSocket PTY in browser |
| Terminal transport | Polling REST | WebSocket push |
| File watching | Watchdog | Chokidar |
| Real-time | SocketIO | Native WS |
| Terminal logs (AI) | File-based | In-memory + file |
| Startup | Python + pip | Node + npm |

## API endpoints

All the same as Python version plus:

| Endpoint | Description |
|----------|-------------|
| `WS /` | WebSocket for tree updates + PTY |
| `GET /api/term/list` | List active terminals |
| `POST /api/term/new` | Create new terminal |
| `POST /api/term/close` | Close terminal |
| `GET /api/term/snapshot` | Full terminal scrollback |
| `POST /api/term/input` | Send input to terminal |
| `GET /api/term/out` | Poll new output (fallback) |
| `POST /api/term/resize` | Resize terminal |

## WebSocket message protocol

```js
// Client → Server
{ type: 'pty_attach', tid: 1 }           // attach to terminal
{ type: 'pty_input',  tid: 1, data: '\r' } // send keystrokes
{ type: 'pty_resize', tid: 1, cols: 120, rows: 40 }
{ type: 'pty_new',    tid: 2 }            // open new terminal
{ type: 'pty_close',  tid: 1 }            // close terminal

// Server → Client
{ type: 'tree_update', data: {...} }      // file tree changed
{ type: 'pty_snapshot', tid, data, cursor } // full scrollback
{ type: 'pty_data',   tid, data }         // new output chunk
{ type: 'pty_opened', tid, name }         // terminal opened
{ type: 'pty_closed', tid }               // terminal closed
{ type: 'pty_exit',   tid }               // shell exited
```