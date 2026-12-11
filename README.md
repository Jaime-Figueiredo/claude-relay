# claude-relay — Claude Code progress display

Claude Code hooks → this relay (on the home server) → a dashboard page on the
Huawei MediaPad T3 7 (BG2-W09), or any browser.

**Docs:** [docs/RUNNING.md](docs/RUNNING.md) covers running it locally, deploying it, installing the hooks, setting up the tablet and troubleshooting.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how it works: the event flow, the API, session state and the design decisions.

## 1. Run the relay (Portainer)
1. Copy `server.js` and the `public/` folder to `/opt/claude-relay` on the server.
2. Portainer → Stacks → Add stack → paste `docker-compose.yml`.
   Set `RELAY_TOKEN` to a long random string. Deploy.
3. Check it: open `http://SERVER-IP:8787/` — it should say "No session yet".

Alternative: `docker build -t claude-relay .` with the Dockerfile.
Keep port 8787 on the LAN only (or behind Tailscale/WireGuard) — don't expose it to the internet.

## 2. Install the hooks (on the machine where Claude Code / VS Code runs)

### Windows (PowerShell, no Git Bash)
1. Copy `claude-relay-hook.ps1` to `C:\Users\<you>\.claude\` and set `$RelayUrl` and `$RelayToken` at its top.
2. Merge `claude-hooks.windows.settings.json` into `C:\Users\<you>\.claude\settings.json`
   (if you already have a `"hooks"` section, merge the event lists).
3. Start a new Claude session and send a prompt.

Each hook runs the script as a PowerShell script block (`"shell": "powershell"`). That means a single PowerShell
process and no execution-policy prompt. `"shell"` needs a recent Claude Code: update the VS Code extension if
the hooks don't run. Debugging: set `$LogFile` in the script, and every event then logs ok/ERROR, the title and the transcript path.

Test without Claude, in PowerShell:
```
Invoke-RestMethod -Uri http://<server-ip>:8787/event -Method Post -ContentType application/json -Headers @{'X-Relay-Token'='<token>'} -Body '{"session_id":"test1","cwd":"C:/x/test","hook_event_name":"UserPromptSubmit"}'
```
A "test" tab should appear on the tablet, and the relay log in Portainer should show the event.

### Linux / macOS
Copy `claude-relay-hook.sh` to `~/.claude/`, set `RELAY_URL` and `RELAY_TOKEN` at its top, and merge
`claude-hooks.linux-mac.settings.json` into `~/.claude/settings.json`.

### Session names
The relay remembers each session's name by session id and saves it to `/data/names.json`
(the `/opt/claude-relay-data` volume, which must be writable by uid 1000), so names survive restarts.
The hooks read the name from the transcript only on **SessionStart, Stop (end of each turn) and
SessionEnd**. Prompts and tool calls just forward the event. The name is the latest `/rename`, otherwise
Claude's automatic title. A new session shows its folder name until the end of its first turn, and a
`/rename` shows up at the end of the current turn.

## 3. Set up the tablet
- Install Fully Kiosk Browser (or any kiosk browser). Start URL: `http://SERVER-IP:8787/`
- Turn on: Keep screen on, Fullscreen / hide status bar, Start on boot, landscape lock.
- Pin one session: `http://SERVER-IP:8787/?project=esp32-keypad`
  (folder name), or `?session=<first chars of session id>`. If you don't pin one, it shows the most recently active session.
- Battery: avoid sitting at 100% for months (risk of swelling). Use a charge limit
  or a smart plug schedule, and check the battery now and then.

## Views: Tabs · Grid · Single
Install the hooks globally (`~/.claude/settings.json`) so every session reports. Tap **☰** on any
screen to switch views. Each tablet remembers its own choice.

- **Tabs** (default): one browser-style tab per session. The tab colour shows the status:
  blue = working, pulsing amber = needs you, green = done, grey = idle / no updates.
  Tap a tab to see that session's details below the tabs. In the menu you can choose whether the view
  **jumps to a tab when its session needs you** (on by default) or stays where you are.
- **Grid**: every session as a tile, up to 9 (1 → 2 → 2×2 → 3×2 → 3×3). Tap a tile to open it in Tabs.
- **Single**: one session on the whole screen, for one tablet per session. Choose Auto (most
  recently active), **Slot 1–4** (the 1st, 2nd… live session in the order they started), or a specific session.
  Give each tablet a different slot and new sessions spread across the tablets on their own.

URLs for bookmarks or kiosk start pages (the URL wins until you choose something with ☰):
`/` (saved view) · `/grid` · `/?view=tabs` · `/?slot=2` · `/?session=a1b2` · `/?project=esp32-keypad`

A session counts as "live" until it ends or has been silent for `ACTIVE_WINDOW_HOURS` (default 3).

## What it shows
- Status: WORKING (blue) · NEEDS YOU (amber, pulsing: permission prompt or idle waiting for input) ·
  DONE (green) · NO UPDATES (working but silent for 10 min) · OFFLINE (relay unreachable)
- Current action: "Editing sleep.c", "Running · Build firmware", …
- Plan: Claude's checklist (TodoWrite or TaskCreate/TaskUpdate) with a progress bar
- Recent: the last 8 steps; turn timer and step count

## Privacy
The relay keeps only short summaries (tool name, file name, Bash description,
checklist text) in memory. It never stores prompts, file contents or command output.
The relay drops sessions after 24 h and forgets live state when it restarts. Only session titles
(`names.json`, kept for 30 days) are saved to disk.

## Tuning
- `public/index.html` is re-read on every page load, so you can edit it without restarting the relay.
- Plain ES5 JS with 1 s XHR polling, chosen on purpose for the old Android 7 WebView.
- `POLL_MS`, `STALE_MS`, `MAX_TODOS` are at the top of the script.
