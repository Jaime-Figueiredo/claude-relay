'use strict';
// Claude progress relay — receives Claude Code hook events and serves a
// tiny status dashboard. No dependencies; needs Node 18+.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8787', 10);
const TOKEN = process.env.RELAY_TOKEN || '';          // required on POST /event when set
const LOG_EVENTS = process.env.LOG_EVENTS !== '0';      // set LOG_EVENTS=0 to quiet the logs
const MAX_BODY = 10 * 1024 * 1024;                     // hook payloads can include big tool output
const SESSION_TTL_MS = 24 * 3600 * 1000;
const LOG_LEN = 8;

const PUBLIC_DIR = path.join(__dirname, 'public');
const sessions = new Map();

// ---------- session names (persisted) ----------
// The hooks send a session's name only about once per turn; the relay remembers it per
// session id and keeps it on disk so names survive relay restarts.
const DATA_DIR = process.env.DATA_DIR || '/data';
const NAMES_FILE = path.join(DATA_DIR, 'names.json');
const NAME_TTL_MS = 30 * 24 * 3600 * 1000;
let names = {};                       // { sessionId: { title, t } }
try { names = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8')) || {}; } catch (e) { names = {}; }
let saveTimer = null;
function saveNames() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const cutoff = Date.now() - NAME_TTL_MS;
    for (const id in names) if (names[id].t < cutoff) delete names[id];
    const tmp = NAMES_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(names), err => {
      if (err) return console.log('could not save names:', err.message);
      fs.rename(tmp, NAMES_FILE, e2 => { if (e2) console.log('could not save names:', e2.message); });
    });
  }, 2000);
}
function setName(s, title) {
  title = short(title, 60);
  if (!title) return;
  const prev = names[s.id];
  if (!prev || prev.title !== title || Date.now() - prev.t > 24 * 3600 * 1000) {
    names[s.id] = { title, t: Date.now() };
    saveNames();
  }
  s.title = title;
}

// ---------- helpers ----------
function short(str, n) {
  str = String(str == null ? '' : str).replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}
function base(p) {
  return String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
}
function hostOf(u) {
  try { return new URL(u).host; } catch (e) { return String(u || ''); }
}

function getSession(id, cwd) {
  let s = sessions.get(id);
  if (!s) {
    s = {
      id, project: '', title: '', status: 'idle', action: 'Waiting for a prompt', detail: '',
      message: '', todos: [], taskSeq: 0, log: [], toolCount: 0,
      firstSeenAt: Date.now(), lastEventAt: Date.now(),
      turnStartedAt: null, turnEndedAt: null,
    };
    if (names[id]) s.title = names[id].title;   // remembered from before
    sessions.set(id, s);
  }
  if (cwd) s.project = base(cwd);
  return s;
}

function addLog(s, text) {
  s.log.unshift({ t: Date.now(), text: short(text, 110) });
  if (s.log.length > LOG_LEN) s.log.length = LOG_LEN;
}

// Turn a tool call into a short human label: [verb, detail]
function describe(tool, i) {
  i = i || {};
  switch (tool) {
    case 'Bash': return ['Running', short(i.description || i.command, 90)];
    case 'Read': return ['Reading', base(i.file_path)];
    case 'Edit': case 'MultiEdit': return ['Editing', base(i.file_path)];
    case 'Write': return ['Writing', base(i.file_path)];
    case 'NotebookEdit': return ['Editing', base(i.notebook_path)];
    case 'Grep': return ['Searching code', short(i.pattern, 60)];
    case 'Glob': return ['Finding files', short(i.pattern, 60)];
    case 'WebSearch': return ['Searching the web', short(i.query, 80)];
    case 'WebFetch': return ['Reading page', hostOf(i.url)];
    case 'Task': case 'Agent': return ['Delegating', short(i.description, 80)];
    case 'TodoWrite': case 'TaskCreate': case 'TaskUpdate': return ['Planning', ''];
    default:
      if (tool && tool.indexOf('mcp__') === 0) {
        const parts = tool.split('__');
        return ['Using ' + parts[1], parts.slice(2).join(' ')];
      }
      return ['Using ' + (tool || 'a tool'), ''];
  }
}

const PLANNING_TOOLS = { TodoWrite: 1, TaskCreate: 1, TaskUpdate: 1, TaskList: 1, TaskGet: 1 };

// Checklist tracking: supports TodoWrite (whole list) and TaskCreate/TaskUpdate (incremental)
function updateTodos(s, tool, input, response) {
  input = input || {};
  if (tool === 'TodoWrite' && Array.isArray(input.todos)) {
    s.todos = input.todos.map((t, n) => ({
      id: String(n + 1),
      text: short(t.content, 100),
      active: short(t.activeForm || t.content, 100),
      status: t.status || 'pending',
    }));
  } else if (tool === 'TaskCreate') {
    let id = null;
    if (response && typeof response === 'object') id = response.id || response.taskId || null;
    if (!id) {
      const m = /task\s*#?\s*(\d+)/i.exec(typeof response === 'string' ? response : JSON.stringify(response || ''));
      if (m) id = m[1];
    }
    if (id && /^\d+$/.test(String(id))) s.taskSeq = Math.max(s.taskSeq, parseInt(id, 10));
    else id = String(++s.taskSeq);
    s.todos.push({
      id: String(id),
      text: short(input.subject, 100),
      active: short(input.activeForm || input.subject, 100),
      status: 'pending',
    });
  } else if (tool === 'TaskUpdate') {
    const t = s.todos.find(x => x.id === String(input.taskId));
    if (!t) return;
    if (input.status === 'deleted') { s.todos = s.todos.filter(x => x !== t); return; }
    if (input.status) t.status = input.status;
    if (input.subject) t.text = short(input.subject, 100);
    if (input.activeForm) t.active = short(input.activeForm, 100);
  }
}

// Only summarized fields are kept — raw payloads (file contents, command
// output) are never stored.
function handle(ev, title) {
  const s = getSession(ev.session_id || 'unknown', ev.cwd);
  if (title) setName(s, title);
  const now = Date.now();
  s.lastEventAt = now;
  const tool = ev.tool_name;

  switch (ev.hook_event_name) {
    case 'SessionStart':
      s.status = 'idle'; s.action = 'Session started'; s.detail = '';
      break;
    case 'UserPromptSubmit':
      s.status = 'working'; s.turnStartedAt = now; s.turnEndedAt = null;
      s.toolCount = 0; s.action = 'Thinking'; s.detail = ''; s.message = '';
      addLog(s, '▶ New prompt');
      break;
    case 'PreToolUse': {
      const d = describe(tool, ev.tool_input);
      s.status = 'working'; s.message = '';
      if (!s.turnStartedAt || s.turnEndedAt) { s.turnStartedAt = now; s.turnEndedAt = null; }
      if (!PLANNING_TOOLS[tool]) { s.action = d[0]; s.detail = d[1]; }
      break;
    }
    case 'PostToolUse': {
      s.status = 'working'; s.message = '';
      updateTodos(s, tool, ev.tool_input, ev.tool_response);
      if (!PLANNING_TOOLS[tool]) {
        s.toolCount++;
        const d = describe(tool, ev.tool_input);
        addLog(s, d[0] + (d[1] ? ' ' + d[1] : ''));
        s.action = 'Thinking'; s.detail = '';
      }
      break;
    }
    case 'Notification':
      s.status = 'waiting';
      s.message = short(ev.message || 'Claude needs your attention', 140);
      addLog(s, '⚠ ' + s.message);
      break;
    case 'Stop':
      s.status = 'done'; s.action = 'Finished'; s.detail = ''; s.message = '';
      s.turnEndedAt = now;
      addLog(s, '✓ Turn finished');
      break;
    case 'SessionEnd':
      s.status = 'ended'; s.action = 'Session ended'; s.detail = '';
      break;
  }
}

// "Live" sessions in a stable order (oldest first), used for slots and the grid.
// A session drops out when it ends or has been silent for ACTIVE_WINDOW_MS
// (covers sessions killed without a SessionEnd event).
const ACTIVE_WINDOW_MS = parseInt(process.env.ACTIVE_WINDOW_HOURS || '3', 10) * 3600 * 1000;
function liveSessions() {
  const cutoff = Date.now() - ACTIVE_WINDOW_MS;
  return Array.from(sessions.values())
    .filter(s => s.status !== 'ended' && s.lastEventAt >= cutoff)
    .sort((a, b) => a.firstSeenAt - b.firstSeenAt);
}

function pickSession(q) {
  const list = Array.from(sessions.values()).sort((a, b) => b.lastEventAt - a.lastEventAt);
  if (q.get('slot')) return liveSessions()[parseInt(q.get('slot'), 10) - 1] || null;
  if (q.get('session')) return list.find(s => s.id.indexOf(q.get('session')) === 0) || null;
  if (q.get('project')) {
    const p = q.get('project').toLowerCase();
    return list.find(s => s.project.toLowerCase() === p) || null;
  }
  return list[0] || null;
}

function publicView(s) {
  if (!s) return null;
  const { taskSeq, ...rest } = s;
  rest.shortId = s.id.slice(0, 4);
  return rest;
}

// ---------- HTTP ----------
function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'POST' && url.pathname === '/event') {
    if (TOKEN && req.headers['x-relay-token'] !== TOKEN) {
      req.resume();
      console.log(new Date().toISOString(), 'REJECTED event from', req.socket.remoteAddress,
        req.headers['x-relay-token'] ? '- wrong token' : '- no X-Relay-Token header');
      return send(res, 401, '{"error":"bad token"}');
    }
    let size = 0, chunks = [], tooBig = false;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; chunks = []; } else if (!tooBig) chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return send(res, 413, '{"error":"too large"}');
      let ev;
      let title = '';
      try { title = Buffer.from(String(req.headers['x-session-title-b64'] || ''), 'base64').toString('utf8'); } catch (e) {}
      try { ev = JSON.parse(Buffer.concat(chunks).toString('utf8')); handle(ev, title); }
      catch (e) {
        console.log(new Date().toISOString(), 'BAD JSON from', req.socket.remoteAddress, '-', e.message);
        return send(res, 400, '{"error":"bad json"}');
      }
      if (LOG_EVENTS) console.log(new Date().toISOString(), 'event', ev.hook_event_name,
        ev.tool_name || '', '| session', String(ev.session_id || '?').slice(0, 4), '|', base(ev.cwd), title ? '| "' + short(title, 40) + '"' : '', '| from', req.socket.remoteAddress);
      res.writeHead(204); res.end();
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/state') {
    const live = liveSessions();
    const out = { now: Date.now() };
    if (url.searchParams.get('all')) {
      out.sessions = live.map(publicView);          // full detail, for the grid
    } else {
      out.session = publicView(pickSession(url.searchParams));
      out.sessions = live.map((s, n) => ({          // light list, for the picker
        slot: n + 1, id: s.id, shortId: s.id.slice(0, 4), project: s.project, title: s.title,
        status: s.status, action: s.action, lastEventAt: s.lastEventAt,
      }));
    }
    return send(res, 200, JSON.stringify(out));
  }

  const PAGES = { '/': 'index.html', '/index.html': 'index.html', '/grid': 'index.html' };
  if (req.method === 'GET' && PAGES[url.pathname]) {
    // re-read each time so you can tweak the pages without restarting
    return fs.readFile(path.join(PUBLIC_DIR, PAGES[url.pathname]), (err, buf) =>
      err ? send(res, 500, 'page missing', 'text/plain') : send(res, 200, buf, 'text/html; charset=utf-8'));
  }

  if (url.pathname === '/health') return send(res, 200, '{"ok":true}');
  send(res, 404, '{"error":"not found"}');
});

setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, s] of sessions) if (s.lastEventAt < cutoff) sessions.delete(id);
}, 600000).unref();

server.listen(PORT, () => console.log('claude-relay listening on :' + PORT + (TOKEN ? ' (token required)' : ' (no token!)')));
