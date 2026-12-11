# Claude Code hook -> claude-relay (Windows PowerShell 5.1 / PowerShell 7)
# Put this file at  C:\Users\<you>\.claude\claude-relay-hook.ps1
# Forwards each hook event, plus the session's name (the latest /rename, otherwise
# Claude's automatic title), read from the session transcript on this PC.

# ---- settings ----
$RelayUrl   = 'http://SERVER-IP:8787/event'
$RelayToken = 'change-me-to-something-long'
$LogFile    = ''   # e.g. "$env:USERPROFILE\claude-relay-hook.log" to debug; '' = silent
# -------------------

$ErrorActionPreference = 'SilentlyContinue'

# The hook payload (JSON) arrives on stdin; read it as UTF-8 so accents survive.
$reader  = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$payload = $reader.ReadToEnd()

$evName = if ($payload -match '"hook_event_name"\s*:\s*"([^"]*)"') { $Matches[1] } else { '?' }

# The relay remembers each session's name, so look it up only when the session opens,
# at the end of each turn, and when it closes; never on prompts or tool calls.
$title = ''
$transcript = ''
$lookUpName = @('SessionStart', 'Stop', 'SessionEnd') -contains $evName

# Find this session's transcript file without parsing the whole payload (it can be large).
if ($lookUpName -and $payload -match '"transcript_path"\s*:\s*"((?:[^"\\]|\\.)*)"') {
    $transcript = $Matches[1] -replace '\\\\', '\'
}

if ($transcript -and (Test-Path -LiteralPath $transcript)) {
    # Latest /rename wins; otherwise the automatic title. Short lines only, so a
    # chat message that merely mentions these words is never mistaken for a title.
    foreach ($kind in 'custom-title', 'ai-title') {
        $line = Select-String -LiteralPath $transcript -Pattern ('"type":"' + $kind + '"') -SimpleMatch -Encoding UTF8 |
                Where-Object { $_.Line.Length -lt 4000 } |
                Select-Object -Last 1
        if ($line) {
            $entry = $line.Line | ConvertFrom-Json
            if ($kind -eq 'custom-title') { $title = $entry.customTitle } else { $title = $entry.aiTitle }
            if ($title) { break }
        }
    }
}

$headers = @{ 'X-Relay-Token' = $RelayToken }
if ($title) {
    # base64 so non-ASCII characters survive the HTTP header
    $headers['X-Session-Title-B64'] = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($title))
}

$status = 'ok'
try {
    Invoke-RestMethod -Uri $RelayUrl -Method Post -ContentType 'application/json' -Headers $headers `
        -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 2 | Out-Null
} catch {
    $status = 'ERROR ' + $_.Exception.Message
}

if ($LogFile) {
    Add-Content -LiteralPath $LogFile -Encoding UTF8 -Value ("{0} {1} {2} title=[{3}] transcript=[{4}]" -f (Get-Date -Format 'HH:mm:ss'), $evName, $status, $title, $transcript)
}

exit 0   # never block or fail Claude
