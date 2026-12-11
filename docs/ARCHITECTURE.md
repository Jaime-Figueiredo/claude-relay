# How claude-relay works

claude-relay shows what Claude Code is doing, live, on a screen that isn't your computer. In practice that
is an old Android tablet next to your desk. Each session's state shows at a glance: working, needs you, or
done.

```
 PC running Claude Code                      Home server (Docker)                 Tablet
 ┌───────────────────────┐   POST /event    ┌──────────────────────┐  GET /state   ┌─────────────┐
 │ Claude Code hooks     │ ───────────────► │ server.js            │ ◄──────────── │ index.html  │
 │  → claude-relay-hook  │  JSON + token    │  in-memory sessions  │   every 1 s   │ (kiosk)     │
 │    (.ps1 / .sh)       │  + title header  │  names.json on disk  │ ────────────► │ Tabs/Grid/  │
 └───────────────────────┘                  └──────────────────────┘   JSON        │ Single      │
                                                                                   └─────────────┘
```

## Files

| File | Role |
|---|---|
| [`server.js`](../server.js) | The relay: an HTTP server with no dependencies (Node 18+). It turns hook events into per-session state and serves the dashboard |
| [`public/index.html`](../public/index.html) | The dashboard: one self-contained page in plain ES5 JS that polls `/state` |
| [`claude-relay-hook.ps1`](../claude-relay-hook.ps1) | Hook script for Windows PowerShell 5.1 / 7 |
| [`claude-relay-hook.sh`](../claude-relay-hook.sh) | Hook script for bash (Linux, macOS, Git Bash) |
| [`claude-hooks.windows.settings.json`](../claude-hooks.windows.settings.json) | `settings.json` snippet that wires the 7 hook events to the `.ps1` |
| [`claude-hooks.linux-mac.settings.json`](../claude-hooks.linux-mac.settings.json) | The same snippet for the `.sh` |
| [`docker-compose.yml`](../docker-compose.yml) | Portainer stack: `node:20-alpine`, with the code bind-mounted read-only and the data volume writable |
| [`Dockerfile`](../Dockerfile) | Alternative: bakes the code into an image |

## 1. Hooks (client side)

Claude Code runs the hook script on 7 events: `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `Notification`, `Stop` and `SessionEnd`. Each time, Claude Code passes the event's JSON payload on stdin.

The script:
1. Reads the payload as UTF-8 and pulls out `hook_event_name` with a regex. It never parses the whole
   payload, because `PostToolUse` payloads can include large tool output.
2. On `SessionStart`, `Stop` and `SessionEnd` only, finds `transcript_path` and searches that JSONL file
   for the session's name. The last `custom-title` (`/rename`) wins, otherwise the last `ai-title` (Claude's
   automatic title). Lines over 4000 characters are skipped, so a chat message that only mentions these words isn't
   mistaken for a title.
3. POSTs the **raw payload unchanged** to `/event` with:
   - `X-Relay-Token: <token>`
   - `X-Session-Title-B64: <base64 UTF-8 title>`, when a title was found. The title is base64-encoded so accents survive in an HTTP header.
4. Always exits 0 within a short timeout (2 s in PowerShell, 1 s in curl). The relay can never block or fail Claude.

The Windows settings use `"shell": "powershell"` and run the file as a `ScriptBlock`. That needs one process and avoids
execution-policy prompts.

## 2. Relay (`server.js`)

### HTTP API

| Method & path | Purpose |
|---|---|
| `POST /event` | Hook payload. Checks `X-Relay-Token` when `RELAY_TOKEN` is set (401 otherwise). Body limit 10 MB (413 if larger), 400 on bad JSON, 204 on success |
| `GET /state` | Light list of live sessions plus one chosen session in full detail. The choice is made by `?slot=N`, `?session=<id prefix>` or `?project=<folder>`, otherwise the most recently active session |
| `GET /state?all=1` | Every live session in full detail. This is what the dashboard uses |
| `GET /`, `/index.html`, `/grid` | The dashboard page, re-read from disk on every request |
| `GET /health` | `{"ok":true}`, used by the Docker healthcheck |

### Session state

Sessions are kept in memory in a `Map` keyed by `session_id`. The relay keeps only summaries:

```js
{
  id, shortId,            // shortId = first 4 chars, shown as #a1b2
  project,                // basename of cwd
  title,                  // from the hook header, or remembered from names.json
  status,                 // idle | working | waiting | done | ended
  action, detail,         // e.g. "Editing", "sleep.c"
  message,                // Notification text when waiting
  todos: [{ id, text, active, status }],
  log: [{ t, text }],     // last 8 steps, newest first
  toolCount, firstSeenAt, lastEventAt, turnStartedAt, turnEndedAt
}
```

Status changes on each event:

| Event | Effect |
|---|---|
| `SessionStart` | `idle`, "Session started" |
| `UserPromptSubmit` | `working`, starts the turn timer, resets the step count, logs "▶ New prompt" |
| `PreToolUse` | `working`, sets the action from the tool (see below) |
| `PostToolUse` | Updates the checklist. Other tools add 1 to the step count, add a log line and go back to "Thinking" |
| `Notification` | `waiting` (NEEDS YOU) and stores the message, e.g. a permission prompt |
| `Stop` | `done`, stops the timer, logs "✓ Turn finished" |
| `SessionEnd` | `ended`, and the session leaves the dashboard |

`describe()` turns tool calls into readable labels: `Bash` → "Running ‹description›",
`Read`/`Edit`/`Write` → the file's basename, `Grep`/`Glob` → the pattern, `WebFetch` → the host, `Task`/`Agent`
→ "Delegating", and `mcp__server__tool` → "Using server tool".

**Checklist:** `TodoWrite` replaces the whole list. `TaskCreate` appends an item, taking its id from the tool response
or from a local counter. `TaskUpdate` changes the status or text, or deletes the item. The planning tools don't
change the current action and don't count as steps.

### Lifetimes

- **Live:** a session is shown while it isn't `ended` and has had an event within `ACTIVE_WINDOW_HOURS` (default 3).
  This covers sessions killed without a `SessionEnd`. Live sessions are listed oldest first, which gives the
  slot numbers.
- **In memory:** a session is dropped 24 h after its last event (checked every 10 min).
- **Names:** `DATA_DIR/names.json` (`{ id: { title, t } }`) is written at most every 2 s, atomically (tmp file then
  rename). Entries expire after 30 days. A new session that reuses a known id gets its name back at once.

## 3. Dashboard (`public/index.html`)

- One page with no build step, written in **ES5** with **XHR polling every 1 s**. Both choices are deliberate, so it runs in the
  Android 7 WebView on the MediaPad T3.
- It polls `/state?all=1` and works out the server-clock offset, so timers stay correct even when the tablet's clock is wrong.
- **Status colours:** blue = WORKING, pulsing amber = NEEDS YOU, green = DONE, grey = IDLE / ENDED / NO UPDATES
  (working but silent for over 10 min, `STALE_MS`), red = OFFLINE (the relay can't be reached).
- **Views**, switched with ☰:
  - **Tabs**: one tab per session, with the selected session's detail below. With *follow* on, it jumps to a
    session when it changes to NEEDS YOU.
  - **Grid**: up to 9 tiles laid out as 1 → 2 → 2×2 → 3×2 → 3×3. Tapping a tile opens it in Tabs.
  - **Single**: one session on the whole screen. Choose Auto, Slot 1–4, or a specific session.
- Settings (`view`, `pick`, `tab`, `follow`) are saved per device in `localStorage` under `claudeRelay.*`. URL parameters
  (`?view=`, `?slot=`, `?session=`, `?project=`, `/grid`) override them until you change something from the menu.
- You can tune the constants at the top of the script: `POLL_MS`, `STALE_MS`, `MAX_TODOS`, `MAX_LOG` and `MAX_TILES`.

## Privacy and security

- The relay never stores prompts, file contents or command output. Only short summaries (tool name, file
  basename, Bash description, checklist text, notification text) are kept, and only in memory.
  The only thing written to disk is session titles in `names.json`.
- The hook does send the **full payload** over the LAN, including tool output. That is why the relay should
  stay on a trusted network or VPN, and why it doesn't run over the internet.
- `RELAY_TOKEN` protects `POST /event` only. The dashboard and `/state` are open to anyone who can reach the port.

## Design decisions

- **No dependencies:** the code is bind-mounted into the stock `node:20-alpine` image, so updating means copying a file.
- **The relay never interprets the transcript:** the client sends only a title, found with a cheap search and only 3 times per turn,
  so the hooks stay fast on every tool call.
- **Fail open:** every hook exits 0 with a short timeout, so a dead relay never slows Claude down.
