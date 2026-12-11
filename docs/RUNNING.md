# Running claude-relay

There are three parts to set up, usually on three different devices:

| Part | Runs on | What it is |
|---|---|---|
| **Relay** | Home server (Docker / Portainer), or any machine with Node 18+ | `server.js` and `public/index.html` |
| **Hooks** | Every computer where Claude Code runs | `claude-relay-hook.ps1` (Windows) or `claude-relay-hook.sh` (Linux/macOS) |
| **Dashboard** | Tablet (or any browser) | Opens `http://SERVER-IP:8787/` |

Choose one token (a long random string) first. The relay and every hook must use the same one.

```powershell
# PowerShell: generate a token
-join ((48..57)+(97..122) | Get-Random -Count 40 | % {[char]$_})
```
```bash
# Linux/macOS
openssl rand -hex 20
```

---

## 1. Try it locally (no Docker)

You only need Node 18 or newer. There are no npm dependencies, so you can skip `npm install`.

**PowerShell**
```powershell
cd claude-relay
New-Item -ItemType Directory -Force data | Out-Null
$env:RELAY_TOKEN = 'test'; $env:DATA_DIR = "$PWD\data"
node server.js
```

**bash**
```bash
cd claude-relay
mkdir -p data
RELAY_TOKEN=test DATA_DIR=./data node server.js
```

The relay should print `claude-relay listening on :8787 (token required)`. Open <http://localhost:8787/>.

Then send a fake event from a second terminal:

```powershell
Invoke-RestMethod -Uri http://localhost:8787/event -Method Post -ContentType application/json `
  -Headers @{'X-Relay-Token'='test'} `
  -Body '{"session_id":"test1","cwd":"C:/x/demo","hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"C:/x/demo/main.c"}}'
```
```bash
curl -X POST http://localhost:8787/event -H 'X-Relay-Token: test' -H 'Content-Type: application/json' \
  -d '{"session_id":"test1","cwd":"/x/demo","hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/x/demo/main.c"}}'
```

A "demo" tab should appear showing **WORKING · Editing main.c**. You can check the raw state at
<http://localhost:8787/state>.

> If you don't set `DATA_DIR`, it defaults to `/data`. On Windows that folder doesn't exist, so the
> relay still runs but logs `could not save names`, and session names are lost when it restarts.

Stop the relay with `Ctrl+C`.

---

## 2. Deploy the relay on the home server

### Option A: Portainer stack (bind mount, the current setup)

The container runs the stock `node:20-alpine` image and reads the code from a host folder. To update
it, copy new files over and restart the container. No image rebuild is needed.

1. On the server, create the folders:
   ```bash
   sudo mkdir -p /opt/claude-relay/public /opt/claude-relay-data
   sudo chown 1000:1000 /opt/claude-relay-data      # the container runs as user "node" (uid 1000)
   ```
2. Copy the code from this repo:
   ```bash
   scp server.js user@SERVER-IP:/opt/claude-relay/
   scp public/index.html user@SERVER-IP:/opt/claude-relay/public/
   ```
3. In Portainer, open **Stacks → Add stack**, paste [`docker-compose.yml`](../docker-compose.yml) and
   replace `RELAY_TOKEN=change-me-to-something-long` with your token. Click **Deploy**.
4. Check it:
   - `http://SERVER-IP:8787/health` → `{"ok":true}`
   - `http://SERVER-IP:8787/` → the dashboard, showing "No session yet"
   - Portainer → the container → Logs → `claude-relay listening on :8787 (token required)`

### Option B: plain Docker image

```bash
docker build -t claude-relay .
docker run -d --name claude-relay --restart unless-stopped \
  -p 8787:8787 -e RELAY_TOKEN=<token> \
  -v claude-relay-data:/data claude-relay
```
The code is copied into the image here, so you need to rebuild after every change.

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Port to listen on |
| `RELAY_TOKEN` | *(empty)* | Required `X-Relay-Token` header on `POST /event`. When empty, anyone on the network can post events and the log warns `(no token!)` |
| `DATA_DIR` | `/data` | Where `names.json` (remembered session names) is saved |
| `ACTIVE_WINDOW_HOURS` | `3` | A session silent for this long drops off the dashboard |
| `LOG_EVENTS` | `1` | `0` stops logging one line per event |

**Security:** keep port 8787 on your LAN, or reach it over Tailscale or WireGuard. The dashboard and `/state` have
no authentication, and the token only protects `POST /event`.

### Updating
- **Dashboard only** (`public/index.html`): copy the file over. The page is re-read on every load, so
  just refresh the tablet.
- **`server.js`**: copy the file, then restart the container (Portainer → container → Restart).
  Live session state is kept only in memory, so it resets. Names come back from `names.json`.

---

## 3. Install the hooks (each computer running Claude Code)

Install the hooks in your **user** settings (`~/.claude/settings.json`) so every project and session reports.

### Windows (PowerShell, works in VS Code and the CLI)

1. Copy `claude-relay-hook.ps1` to `C:\Users\<you>\.claude\claude-relay-hook.ps1`.
2. Edit the top of that copy:
   ```powershell
   $RelayUrl   = 'http://SERVER-IP:8787/event'
   $RelayToken = '<token>'
   ```
3. Merge the `"hooks"` block of [`claude-hooks.windows.settings.json`](../claude-hooks.windows.settings.json)
   into `C:\Users\<you>\.claude\settings.json`. If you already have hooks for the same event, add
   these entries to that event's list rather than replacing it.
4. Start a **new** Claude Code session and send a prompt. The session should appear on the dashboard.

The hooks use `"shell": "powershell"` and run the script as a script block. That means one PowerShell process
per event and no execution-policy prompt. It needs a recent Claude Code version: if nothing happens,
update the VS Code extension or CLI.

### Linux / macOS (also Git Bash on Windows)

1. Copy `claude-relay-hook.sh` to `~/.claude/claude-relay-hook.sh`. The settings run it with `bash`, so it
   doesn't need to be executable.
2. Set `RELAY_URL` and `RELAY_TOKEN` at the top.
3. Merge [`claude-hooks.linux-mac.settings.json`](../claude-hooks.linux-mac.settings.json) into `~/.claude/settings.json`.
4. It needs `curl`, `grep`, `sed` and `base64`, which come preinstalled almost everywhere.

### Check the hooks

- Turn on the hook log: set `$LogFile = "$env:USERPROFILE\claude-relay-hook.log"` (PowerShell) or
  `LOG_FILE="$HOME/claude-relay-hook.log"` (bash). Every event then writes a line with `ok`/`ERROR`
  or an HTTP code, the title found and the transcript path.
- Watch the relay log in Portainer. Each event logs one line:
  `event PreToolUse Edit | session a1b2 | my-project | "Session title" | from 192.168.1.20`.

---

## 4. Set up the tablet

Huawei MediaPad T3 7 (Android 7), or any device with a browser:

1. Install **Fully Kiosk Browser** (or any kiosk browser). Set the start URL to `http://SERVER-IP:8787/`.
2. Turn on: *Keep screen on*, *Fullscreen / hide status bar*, *Start on boot*, *landscape lock*.
3. Tap **☰** on the dashboard to choose a view (Tabs / Grid / Single). Each device remembers its
   own choice in `localStorage`.

Useful start URLs (a URL parameter wins until you change the view from ☰):

| URL | Shows |
|---|---|
| `/` | The view saved on this device (Tabs by default) |
| `/grid` | All live sessions as tiles |
| `/?view=tabs` | Tabs view |
| `/?slot=2` | Single view of the 2nd live session (in the order they started) |
| `/?session=a1b2` | Single view of the session whose id starts with `a1b2` |
| `/?project=esp32-keypad` | Single view of the latest session in that folder |

If you have several tablets, give each one a different `?slot=N`. New sessions then spread across
them automatically.

**Battery:** a tablet left plugged in at 100% for months can swell. Use a charge limit or a smart plug
schedule.

---

## Troubleshooting

| Symptom | Check |
|---|---|
| Dashboard says **OFFLINE** | The relay isn't reachable from the tablet: check the container is running, the IP and port, and firewalls |
| Relay log shows `REJECTED … wrong token` / `no X-Relay-Token header` | The token in the hook script doesn't match `RELAY_TOKEN` |
| Relay log shows nothing when you prompt | The hooks aren't running: start a new session, check `settings.json` is valid JSON, turn on `$LogFile`, update Claude Code |
| Hook log shows `ERROR Unable to connect` | Wrong `$RelayUrl`, or the PC can't reach the server (VPN, firewall) |
| Tab shows the folder name instead of the session title | Expected until the first turn ends. Titles are read on SessionStart, Stop and SessionEnd. A `/rename` shows up at the end of the current turn |
| Names lost after a relay restart | `/opt/claude-relay-data` is missing or isn't owned by uid 1000. Look for `could not save names` in the log |
| Session stuck on **NO UPDATES** | It was "working" but silent for 10 min, usually because Claude was killed without a Stop event. It drops off after `ACTIVE_WINDOW_HOURS` |
| `BAD JSON` in the relay log | Something posted a body that isn't JSON. Use the test commands above to compare |
