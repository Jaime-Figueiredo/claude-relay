#!/usr/bin/env bash
# Claude Code hook -> claude-relay.
# Forwards the hook event and adds the session's title (from /rename, or
# Claude's automatic title), read from the session transcript on this computer.
# Works in bash on Linux/macOS and in Git Bash on Windows. Needs: curl, grep, sed, base64.

RELAY_URL="http://YOUR-SERVER:8787/event"
RELAY_TOKEN="change-me-to-something-long"
LOG_FILE=""   # set to "$HOME/claude-relay-hook.log" to debug, "" to stay silent

payload=$(cat)

event=$(printf '%s' "$payload" | grep -oE '"hook_event_name" *: *"[^"]*"' | head -n1 | sed -E 's/.*"([^"]*)"$/\1/')

# The relay remembers each session's name, so look it up only when the session opens, at the end of each turn, and when it closes.
case "$event" in SessionStart|Stop|SessionEnd) lookup=1 ;; *) lookup=0 ;; esac

# This session's transcript (JSONL). Backslashes -> slashes so Windows paths work in Git Bash.
transcript=$(printf '%s' "$payload" \
  | grep -oE '"transcript_path" *: *"([^"\\]|\\.)*"' | head -n1 \
  | sed -E 's/^"transcript_path" *: *"//; s/"$//' | tr '\\' '/' | tr -s '/')

# Title: the latest /rename wins; otherwise Claude's automatic title.
title=""
if [ "$lookup" = 1 ] && [ -n "$transcript" ] && [ -f "$transcript" ]; then
  title=$(grep -oE '"customTitle" *: *"([^"\\]|\\.)*"' "$transcript" | tail -n1 \
    | sed -E 's/^"customTitle" *: *"//; s/"$//')
  if [ -z "$title" ]; then
    title=$(grep -oE '"aiTitle" *: *"([^"\\]|\\.)*"' "$transcript" | tail -n1 \
      | sed -E 's/^"aiTitle" *: *"//; s/"$//')
  fi
  title=$(printf '%s' "$title" | sed -e 's/\\"/"/g' -e 's/\\\\/\\/g')
fi

args=(-s --max-time 1 -X POST "$RELAY_URL"
      -H 'Content-Type: application/json' -H "X-Relay-Token: $RELAY_TOKEN"
      --data-binary @- -o /dev/null)
# base64 so accents and other non-ASCII characters survive the HTTP header
[ -n "$title" ] && args+=(-H "X-Session-Title-B64: $(printf '%s' "$title" | base64 | tr -d '\r\n')")

if [ -n "$LOG_FILE" ]; then
  code=$(printf '%s' "$payload" | curl "${args[@]}" -w '%{http_code}' 2>>"$LOG_FILE")
  printf '%s %s HTTP %s title=[%s] transcript=[%s]\n' "$(date +%T)" "$event" "$code" "$title" "$transcript" >> "$LOG_FILE"
else
  printf '%s' "$payload" | curl "${args[@]}" >/dev/null 2>&1
fi
exit 0   # never block or fail Claude
