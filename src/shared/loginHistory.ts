/**
 * Who has logged into this host — history, failed attempts, last login per
 * account, and who is online right now.
 *
 * Asked for rather than sampled, like sysinfo and listeningPorts: a login
 * record is written when somebody logs in, not every two seconds, and the card
 * that shows it is opened when a person asks "who has been on this box". The
 * whole read is one round trip.
 *
 * ── POSIX sources ───────────────────────────────────────────────────────────
 *
 *  - `last` (wtmp): every login and logout, with terminal, source address,
 *    full timestamps and duration. `-x` adds reboot/shutdown/runlevel rows,
 *    which are the same file's record of when the host went down and came back.
 *  - `lastb` (btmp): failed login attempts. btmp is normally root-only, and an
 *    unreadable btmp is reported as `denied` — never as "no failures". A
 *    missing btmp is `absent`, which is a different fix.
 *  - `lastlog`: the last login of every account, including accounts that have
 *    never logged in. Removed from some newer distributions, so `no-tool` is a
 *    normal answer and not an error.
 *  - `who -u` and `w`: sessions online right now, with idle time, pid and the
 *    command each session is running.
 *
 * ── What a session ran ──────────────────────────────────────────────────────
 *
 * Login records say who came in and when, not what they did. Shell history is
 * the one record an ordinary account leaves behind: zsh's extended history,
 * fish's history and bash's `#<epoch>` timestamp lines all carry a time per
 * command, so a command can be matched to the login whose window contains it.
 * A history file without timestamps (the default bash file) is reported as
 * untimed; its newest entries are listed on the command subpage with no time
 * and marked unmatched, never attributed to a session.
 *
 * On Windows, 4688 process-creation events carry the command line when
 * process-creation auditing is enabled; they are matched the same way by user
 * and time window. Without auditing there is simply no command record.
 *
 * ── Windows ─────────────────────────────────────────────────────────────────
 *
 * A Windows machine has no wtmp/btmp/lastlog. `localExec` on Windows runs the
 * shared POSIX commands through Git Bash/MSYS, so the command builder branches
 * on `uname -s` and runs a PowerShell collector there instead. It reads
 * `Win32_LogonSession`/`Win32_LoggedOnUser` for current sessions and the
 * Security event log for logons (4624), failed logons (4625) and logoffs
 * (4634), matching a logoff to its logon by the logon id so a session can show
 * its duration. The Security log is administrator-only; that refusal is
 * reported as `denied`, and current sessions still answer without it.
 *
 * ── Honesty and bounds ──────────────────────────────────────────────────────
 *
 * Everything a host prints is free text until it parses. Usernames, terminals,
 * addresses, commands and error sentences are stripped of control characters
 * and bounded before they leave this module, because they are drawn in a panel.
 *
 * Every section is capped on the host before it is sent, and each pipeline is
 * also capped in bytes. A host with a decade of wtmp or a thousand accounts
 * must not blow the transport's 200 KB output cap and truncate the sections
 * that follow it — a cut in the middle of the stream would lose the online
 * sessions and the status lines silently.
 */

export type LoginSourceState =
  | 'ok'
  | 'denied'
  | 'absent'
  | 'no-tool'
  | 'unsupported'
  | 'error'

export interface LoginSourceStatus {
  state: LoginSourceState
  /** The tool that answered, or the host's own error sentence. */
  detail: string
  /** Non-empty lines the host reported before our cap, when it said. */
  total: number | null
  /** True when the host returned more rows than the cap. */
  truncated: boolean
}

/** Extra fields the Windows Security log carries for one logon. */
export interface LogonDetail {
  /** Windows logon type (2 interactive, 10 RDP, 3 network, 5 service…). */
  logonType: number | null
  domain?: string
  auth?: string
  process?: string
  workstation?: string
  sessionId?: string
  failure?: string
}

/** One command line collected from shell history or process auditing. */
export interface CommandRecord {
  /** Stable opaque identity used when the record is deleted locally. */
  id: string
  user: string
  /** Host wall-clock time as YYYY-MM-DD HH:mm:ss, or null when the history had no timestamp. */
  at: string | null
  atMs: number | null
  /** The command line, control characters stripped and bounded. */
  command: string
  /** The source that recorded it: bash, zsh, fish or windows. */
  source: string
  /** True when a timestamped command fell inside a login window. */
  matched: boolean
  /** The matched login's terminal, source address and time, when matched. */
  loginAt?: string
  tty?: string
  from?: string
}

/** What could be read while collecting command history. */
export interface CommandHistorySummary {
  /** Shells whose history was read, e.g. ["bash", "zsh"]. */
  shells: string[]
  /** Some history entries had no timestamp. */
  untimed: boolean
  /** Some history file existed but could not be read. */
  denied: boolean
}

export interface LoginRecord {
  kind: 'login' | 'reboot' | 'shutdown' | 'runlevel'
  user: string
  tty: string
  from: string
  /** Host wall-clock login time as YYYY-MM-DD HH:mm:ss. */
  loginAt: string
  /** Parsed instant, epoch ms, when the host's timezone was known. */
  loginMs: number | null
  /** Host wall-clock logout time as YYYY-MM-DD HH:mm:ss, when recorded. */
  logoutAt: string | null
  logoutMs: number | null
  /** Duration text or status as printed, e.g. "still logged in", "01:23". */
  status: string
  active: boolean
  durationSec: number | null
  detail?: LogonDetail
}

export interface FailedLoginRecord {
  user: string
  tty: string
  from: string
  /** Host wall-clock time as YYYY-MM-DD HH:mm:ss. */
  at: string
  atMs: number | null
  detail?: LogonDetail
}

export interface AccountLastLogin {
  user: string
  tty: string
  from: string
  /** Host wall-clock time as YYYY-MM-DD HH:mm:ss, or null when never. */
  at: string | null
  atMs: number | null
  never: boolean
}

export interface OnlineSession {
  user: string
  tty: string
  from: string
  /** Host wall-clock login time as YYYY-MM-DD HH:mm:ss. */
  loginAt: string
  loginMs: number | null
  idle: string
  pid: number | null
  /** The command the session is running, when `w` reported it. */
  what: string
  /** JCPU / PCPU as `w` printed them, when present. */
  cpu: string
  detail?: LogonDetail
}

export interface LoginHistoryInfo {
  platform: 'posix' | 'windows'
  /** wtmp records: user sessions plus reboot/shutdown/runlevel events. */
  records: LoginRecord[]
  /** btmp records (POSIX) or 4625 events (Windows). */
  failed: FailedLoginRecord[]
  /** lastlog rows (POSIX); empty on Windows. */
  accounts: AccountLastLogin[]
  /** Sessions logged in right now. */
  online: OnlineSession[]
  /** Commands collected from shell history or Windows 4688, newest first. */
  commands: CommandRecord[]
  /** What could be read while collecting the command list. */
  commandsSummary: CommandHistorySummary
  /** Start of wtmp coverage as YYYY-MM-DD HH:mm:ss (host sentence as fallback). */
  historyWindow: string | null
  /** Start of btmp coverage as YYYY-MM-DD HH:mm:ss (host sentence as fallback). */
  failedWindow: string | null
  sources: {
    history: LoginSourceStatus
    failed: LoginSourceStatus
    accounts: LoginSourceStatus
    online: LoginSourceStatus
  }
  /** Host timezone offset in minutes east of UTC, from `date +%z`. */
  tzOffsetMinutes: number | null
  /** Host clock when the probe ran, epoch ms. */
  hostNow: number | null
}

/** Record identities and command ids hidden from this app's view on one host. */
export interface LoginHistorySuppression {
  records: string[]
  commands: string[]
}

/** Two 53-bit string hashes — stable across runs and cheap in shared code. */
function cyrb53(str: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

function stableHash(parts: Array<string | number | null | undefined>): string {
  const s = JSON.stringify(parts)
  return `${cyrb53(s, 0).toString(36)}-${cyrb53(s, 1).toString(36)}`
}

/** Identity of one login/system record, independent of its logout time. */
export function loginRecordId(
  r: Pick<LoginRecord, 'kind' | 'user' | 'tty' | 'from' | 'loginAt'>
): string {
  return stableHash(['login', r.kind, r.user, r.tty, r.from, r.loginAt])
}

export function failedRecordId(r: Pick<FailedLoginRecord, 'user' | 'tty' | 'from' | 'at'>): string {
  return stableHash(['failed', r.user, r.tty, r.from, r.at])
}

export function accountRecordId(
  a: Pick<AccountLastLogin, 'user' | 'tty' | 'from' | 'at' | 'never'>
): string {
  return stableHash(['account', a.user, a.tty, a.from, a.never ? null : a.at])
}

/**
 * Remove locally deleted records from one read. The host's own files are
 * never touched: deletion is an app-side suppression list keyed by the
 * record's stable identity, applied again after every refresh.
 */
export function applyLoginHistorySuppression(
  info: LoginHistoryInfo,
  suppression: LoginHistorySuppression
): LoginHistoryInfo {
  const deletedRecords = new Set(suppression.records)
  const deletedCommands = new Set(suppression.commands)
  if (deletedRecords.size === 0 && deletedCommands.size === 0) return info
  return {
    ...info,
    records: deletedRecords.size
      ? info.records.filter((r) => !deletedRecords.has(loginRecordId(r)))
      : info.records,
    failed: deletedRecords.size
      ? info.failed.filter((r) => !deletedRecords.has(failedRecordId(r)))
      : info.failed,
    accounts: deletedRecords.size
      ? info.accounts.filter((a) => !deletedRecords.has(accountRecordId(a)))
      : info.accounts,
    commands: deletedCommands.size
      ? info.commands.filter((c) => !deletedCommands.has(c.id))
      : info.commands
  }
}

/** Row caps applied on the host before sending. */
export const LOGIN_HISTORY_LIMITS = {
  history: 1000,
  failed: 400,
  accounts: 400,
  online: 100
} as const

const MARK = (name: string): string => `===OM_LOGIN_${name}===`
const NO_POWERSHELL = '===OM_LOGIN_NO_POWERSHELL==='

const SECTION_NAMES = [
  'META',
  'WTMP',
  'WTMP_STATE',
  'BTMP',
  'BTMP_STATE',
  'LASTLOG',
  'LASTLOG_STATE',
  'WHO',
  'WHO_STATE',
  'W',
  'W_STATE',
  'HIST'
] as const

// ---------------------------------------------------------------------------
// Windows collector
// ---------------------------------------------------------------------------

/**
 * The PowerShell half.
 *
 * `Get-WinEvent -FilterXPath` filters in the Event Log service rather than
 * shipping the last thousand service-logon events across the process boundary
 * and discarding them here: an unfiltered scan of the same log took ~9s, the
 * filtered one ~2s.
 *
 * `Properties` is read by index rather than parsing every event's XML. The
 * field order of 4624/4625/4634 has been fixed since Vista; a count check
 * guards the indices, and an event of an unexpected shape is skipped rather
 * than reported with fields shifted one place.
 *
 * 4624 is filtered to interactive logons (2 interactive, 10 remote
 * interactive, 11 cached interactive, 12 cached remote interactive). Type 3
 * (network) and type 5 (service) logons happen hundreds of times an hour and
 * are not somebody logging in at a console or an RDP session. Failed 4625 is
 * kept for every logon type, because a failed network logon is exactly what
 * an operator wants to see.
 */
const WINDOWS_LOGIN_PS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$result = [ordered]@{
  platform = 'windows'
  admin = $false
  generatedAt = (Get-Date).ToString('o')
  sessions = @()
  sessionsStatus = 'ok'
  sessionsDetail = ''
  events = @()
  logoffs = @{}
  scanned = 0
  truncated = $false
  securityStatus = 'ok'
  securityDetail = ''
  processes = @()
  processStatus = 'ok'
  processDetail = ''
}
try {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  $result.admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {}
try {
  $links = @(Get-CimInstance Win32_LoggedOnUser -ErrorAction Stop)
  $byId = @{}
  foreach ($l in $links) {
    $id = [string]$l.Dependent.LogonId
    if ($id -and -not $byId.ContainsKey($id)) { $byId[$id] = "$($l.Antecedent.Domain)\\$($l.Antecedent.Name)" }
  }
  $rows = @()
  foreach ($s in @(Get-CimInstance Win32_LogonSession -ErrorAction Stop | Where-Object { $_.LogonType -in 2,10,11,12 })) {
    $id = [string]$s.LogonId
    $user = $byId[$id]
    if (-not $user) { continue }
    $start = $null
    if ($s.StartTime) { try { $start = $s.StartTime.ToString('o') } catch {} }
    $rows += [pscustomobject]@{ id = $id; type = [int]$s.LogonType; start = $start; auth = [string]$s.AuthenticationPackage; user = $user }
  }
  $result.sessions = @($rows)
} catch {
  $result.sessionsStatus = 'error'
  $result.sessionsDetail = [string]$_.Exception.Message
}
try {
  $logoffs = @{}
  $lo = @(Get-WinEvent -FilterHashtable @{LogName='Security'; Id=4634} -MaxEvents 400 -ErrorAction Stop)
  foreach ($e in $lo) {
    $p = $e.Properties
    if ($p.Count -lt 5) { continue }
    $sid = [string]$p[3].Value
    if ($sid -and -not $logoffs.ContainsKey($sid)) { $logoffs[$sid] = $e.TimeCreated.ToString('o') }
  }
  $result.logoffs = $logoffs
} catch {}
try {
  $xp = '*[System[EventID=4624] and EventData[Data[@Name="LogonType"]="2" or Data[@Name="LogonType"]="10" or Data[@Name="LogonType"]="11" or Data[@Name="LogonType"]="12"]] or *[System[EventID=4625]]'
  $ev = @(Get-WinEvent -LogName Security -FilterXPath $xp -MaxEvents 200 -ErrorAction Stop)
  $result.scanned = $ev.Count
  if ($ev.Count -ge 200) { $result.truncated = $true }
  $rows = @()
  foreach ($e in $ev) {
    $p = $e.Properties
    $time = $e.TimeCreated.ToString('o')
    if ($e.Id -eq 4624) {
      if ($p.Count -lt 20) { continue }
      $lt = 0; [void][int]::TryParse([string]$p[8].Value, [ref]$lt)
      $rows += [pscustomobject]@{
        id = 4624; time = $time
        user = [string]$p[5].Value; domain = [string]$p[6].Value
        type = $lt; ip = [string]$p[18].Value; ws = [string]$p[11].Value
        auth = [string]$p[10].Value; proc = [string]$p[17].Value
        lp = [string]$p[9].Value; sid = [string]$p[7].Value
      }
    } elseif ($e.Id -eq 4625) {
      if ($p.Count -lt 21) { continue }
      $lt = 0; [void][int]::TryParse([string]$p[10].Value, [ref]$lt)
      $rows += [pscustomobject]@{
        id = 4625; time = $time
        user = [string]$p[5].Value; domain = [string]$p[6].Value
        type = $lt; ip = [string]$p[19].Value; ws = [string]$p[13].Value
        auth = [string]$p[12].Value; proc = [string]$p[18].Value
        lp = [string]$p[11].Value; status = [string]$p[7].Value
        sub = [string]$p[9].Value; reason = [string]$p[8].Value
        sid = ''
      }
    }
  }
  $result.events = @($rows)
} catch {
  $msg = [string]$_.Exception.Message
  if ($msg -match 'No events were found|no events|没有找到|找不到') {
    $result.securityStatus = 'ok'
  } else {
    $result.securityStatus = 'denied'
    if ($result.admin -and $msg -notmatch 'unauthorized|access|denied|privilege|permission|未经授权|拒绝访问|权限') { $result.securityStatus = 'error' }
    $result.securityDetail = $msg
  }
}
if ($result.securityStatus -eq 'ok') {
  try {
    $pe = @(Get-WinEvent -FilterHashtable @{LogName='Security'; Id=4688} -MaxEvents 100 -ErrorAction Stop)
    $prows = @()
    foreach ($e in $pe) {
      $p = $e.Properties
      if ($p.Count -lt 6) { continue }
      $cl = ''
      if ($p.Count -gt 8) { $cl = [string]$p[8].Value }
      if (-not $cl) { continue }
      $u = [string]$p[1].Value
      if (-not $u) { continue }
      if ($u -match '^(SYSTEM|LOCAL SERVICE|NETWORK SERVICE|ANONYMOUS LOGON|DWM-|UMFD-|Window Manager|Font Driver Host)' -or $u.EndsWith('$')) { continue }
      if ($cl.Length -gt 240) { $cl = $cl.Substring(0, 240) }
      $prows += [pscustomobject]@{
        time = $e.TimeCreated.ToString('o')
        user = $u; cmd = $cl
      }
    }
    $result.processes = @($prows)
  } catch {
    $msg = [string]$_.Exception.Message
    if ($msg -notmatch 'No events were found|no events|没有找到|找不到') {
      if ($msg -match 'unauthorized|access|denied|privilege|permission|未经授权|拒绝访问|权限') {
        $result.processStatus = 'denied'
      } else {
        $result.processStatus = 'error'
      }
      $result.processDetail = $msg
    }
  }
} else {
  $result.processStatus = $result.securityStatus
  $result.processDetail = $result.securityDetail
}
$result | ConvertTo-Json -Depth 5 -Compress`

/**
 * The POSIX half, one script with every probe guarded.
 *
 * `LC_ALL=C` is set for the whole script: `last`, `lastb`, `lastlog` and `who`
 * print month and weekday names through the locale, and a host in de_DE would
 * emit `So 20 Dez` — parseable by nobody.
 *
 * Each probe tries the richest flag set first and falls back: util-linux's
 * `last` has `-F -w -i -x`, BSD/macOS has `-w -y` but not `-F`/`-i`/`-x`,
 * and BusyBox may only accept plain `last`. A failed attempt's stderr is
 * captured and inspected, so "no such file", "permission denied" and "not
 * installed" stay three different answers.
 */
function posixScriptLines(): string[] {
  const mark = (name: string): string => `echo '${MARK(name)}'`
  const stateBlock = (name: string, prefix: string): string[] => [
    mark(`${name}_STATE`),
    `printf '%s\\n' "$${prefix}_STATE"`,
    `printf '%s\\n' "$${prefix}_DETAIL"`,
    `printf 'TOTAL %s\\n' "$${prefix}_TOTAL"`
  ]
  return [
    'export LC_ALL=C',
    mark('META'),
    `printf 'TZ %s\\n' "$(date +%z 2>/dev/null)"`,
    `printf 'NOW %s\\n' "$(date +%s 2>/dev/null)"`,
    `printf 'YEAR %s\\n' "$(date +%Y 2>/dev/null)"`,
    `printf 'UNAME %s\\n' "$(uname -s 2>/dev/null)"`,

    mark('WTMP'),
    "LOG_OUT=''",
    "LOG_STATE='no-tool'",
    "LOG_DETAIL=''",
    'LOG_TOTAL=0',
    'if command -v last >/dev/null 2>&1; then',
    "  LOG_STATE='error'",
    "  if LOG_OUT=$(last -F -w -i -x 2>&1); then LOG_STATE='ok'; LOG_DETAIL='last -F -w -i -x'",
    "  elif LOG_OUT=$(last -F -w -i 2>&1); then LOG_STATE='ok'; LOG_DETAIL='last -F -w -i'",
    "  elif LOG_OUT=$(last -w -y 2>&1); then LOG_STATE='ok'; LOG_DETAIL='last -w -y'",
    "  elif LOG_OUT=$(last -w 2>&1); then LOG_STATE='ok'; LOG_DETAIL='last -w'",
    "  elif LOG_OUT=$(last 2>&1); then LOG_STATE='ok'; LOG_DETAIL='last'",
    '  fi',
    "  if [ \"$LOG_STATE\" = 'ok' ]; then",
    "    LOG_TOTAL=$(printf '%s\\n' \"$LOG_OUT\" | grep -c . 2>/dev/null || true)",
    "    printf '%s\\n' \"$LOG_OUT\" | grep -i '^wtmp begins' | head -n 1",
    `    printf '%s\\n' "$LOG_OUT" | head -n ${LOGIN_HISTORY_LIMITS.history} | head -c 80000`,
    '    echo',
    '  else',
    "    LOG_DETAIL=$(printf '%s' \"$LOG_OUT\" | head -n 1 | cut -c1-300)",
    '  fi',
    'fi',
    ...stateBlock('WTMP', 'LOG'),

    mark('BTMP'),
    "BT_OUT=''",
    "BT_STATE='no-tool'",
    "BT_DETAIL=''",
    'BT_TOTAL=0',
    'if command -v lastb >/dev/null 2>&1; then',
    "  BT_STATE='error'",
    "  if BT_OUT=$(lastb -F -w -i 2>&1); then BT_STATE='ok'; BT_DETAIL='lastb -F -w -i'",
    "  elif BT_OUT=$(lastb -F -w 2>&1); then BT_STATE='ok'; BT_DETAIL='lastb -F -w'",
    "  elif BT_OUT=$(lastb -w 2>&1); then BT_STATE='ok'; BT_DETAIL='lastb -w'",
    "  elif BT_OUT=$(lastb 2>&1); then BT_STATE='ok'; BT_DETAIL='lastb'",
    '  fi',
    'elif command -v last >/dev/null 2>&1; then',
    "  BT_STATE='error'",
    "  if BT_OUT=$(last -f /var/log/btmp -F -w -i 2>&1); then BT_STATE='ok'; BT_DETAIL='last -f /var/log/btmp -F -w -i'",
    "  elif BT_OUT=$(last -f /var/log/btmp -F -w 2>&1); then BT_STATE='ok'; BT_DETAIL='last -f /var/log/btmp -F -w'",
    "  elif BT_OUT=$(last -f /var/log/btmp 2>&1); then BT_STATE='ok'; BT_DETAIL='last -f /var/log/btmp'",
    '  fi',
    'fi',
    "if [ \"$BT_STATE\" = 'ok' ]; then",
    "  BT_TOTAL=$(printf '%s\\n' \"$BT_OUT\" | grep -c . 2>/dev/null || true)",
    "  printf '%s\\n' \"$BT_OUT\" | grep -i '^btmp begins' | head -n 1",
    `  printf '%s\\n' "$BT_OUT" | head -n ${LOGIN_HISTORY_LIMITS.failed} | head -c 28000`,
    '  echo',
    'else',
    "  BT_DETAIL=$(printf '%s' \"$BT_OUT\" | head -n 1 | cut -c1-300)",
    'fi',
    ...stateBlock('BTMP', 'BT'),

    mark('LASTLOG'),
    "LL_OUT=''",
    "LL_STATE='no-tool'",
    "LL_DETAIL=''",
    'LL_TOTAL=0',
    'if command -v lastlog >/dev/null 2>&1; then',
    "  LL_STATE='error'",
    "  if LL_OUT=$(lastlog 2>&1); then LL_STATE='ok'; LL_DETAIL='lastlog'; fi",
    'elif command -v lastlog2 >/dev/null 2>&1; then',
    "  LL_STATE='error'",
    "  if LL_OUT=$(lastlog2 2>&1); then LL_STATE='ok'; LL_DETAIL='lastlog2'; fi",
    'fi',
    "if [ \"$LL_STATE\" = 'ok' ]; then",
    "  LL_TOTAL=$(printf '%s\\n' \"$LL_OUT\" | grep -c . 2>/dev/null || true)",
    `  printf '%s\\n' "$LL_OUT" | head -n ${LOGIN_HISTORY_LIMITS.accounts} | head -c 28000`,
    '  echo',
    'else',
    "  LL_DETAIL=$(printf '%s' \"$LL_OUT\" | head -n 1 | cut -c1-300)",
    'fi',
    ...stateBlock('LASTLOG', 'LL'),

    mark('WHO'),
    "WH_OUT=''",
    "WH_STATE='no-tool'",
    "WH_DETAIL=''",
    'WH_TOTAL=0',
    'if command -v who >/dev/null 2>&1; then',
    "  WH_STATE='error'",
    "  if WH_OUT=$(who -u 2>&1); then WH_STATE='ok'; WH_DETAIL='who -u'",
    "  elif WH_OUT=$(who 2>&1); then WH_STATE='ok'; WH_DETAIL='who'",
    '  fi',
    'fi',
    "if [ \"$WH_STATE\" = 'ok' ]; then",
    "  WH_TOTAL=$(printf '%s\\n' \"$WH_OUT\" | grep -c . 2>/dev/null || true)",
    `  printf '%s\\n' "$WH_OUT" | head -n ${LOGIN_HISTORY_LIMITS.online} | head -c 8000`,
    '  echo',
    'else',
    "  WH_DETAIL=$(printf '%s' \"$WH_OUT\" | head -n 1 | cut -c1-300)",
    'fi',
    ...stateBlock('WHO', 'WH'),

    mark('W'),
    "W_OUT=''",
    "W_STATE='no-tool'",
    "W_DETAIL=''",
    'W_TOTAL=0',
    'if command -v w >/dev/null 2>&1; then',
    "  W_STATE='error'",
    "  if W_OUT=$(w -h 2>&1); then W_STATE='ok'; W_DETAIL='w -h'",
    "  elif W_OUT=$(w 2>&1); then W_STATE='ok'; W_DETAIL='w'",
    '  fi',
    'fi',
    "if [ \"$W_STATE\" = 'ok' ]; then",
    "  W_TOTAL=$(printf '%s\\n' \"$W_OUT\" | grep -c . 2>/dev/null || true)",
    `  printf '%s\\n' "$W_OUT" | head -n ${LOGIN_HISTORY_LIMITS.online} | head -c 8000`,
    '  echo',
    'else',
    "  W_DETAIL=$(printf '%s' \"$W_OUT\" | head -n 1 | cut -c1-300)",
    'fi',
    ...stateBlock('W', 'W'),

    // Shell history, capped so the sections above still fit under the
    // transport's output cap. The newest lines of each file are enough to
    // cover recent logins; a command line is cut to 300 bytes so one huge
    // pipeline cannot crowd out the rest of the history.
    mark('HIST'),
    'HIST_LEFT=28000',
    'HIST_FILES=0',
    "HIST_SEEN='|'",
    'hist_scan() {',
    '  _hu="$1"',
    '  _hh="$2"',
    '  [ -n "$_hu" ] || return 0',
    '  [ -n "$_hh" ] || return 0',
    '  case "$HIST_SEEN" in *"|$_hh|"*) return 0 ;; esac',
    '  HIST_SEEN="$HIST_SEEN$_hh|"',
    '  [ -d "$_hh" ] || return 0',
    '  if [ ! -x "$_hh" ]; then',
    "    printf 'H %s history denied %s\\n' \"$_hu\" \"$_hh\"",
    '    return 0',
    '  fi',
    '  for _spec in bash:.bash_history zsh:.zsh_history fish:.local/share/fish/fish_history; do',
    '    [ "$HIST_LEFT" -gt 0 ] || return 0',
    '    [ "$HIST_FILES" -lt 16 ] || return 0',
    '    _hsh=${_spec%%:*}',
    '    _hrel=${_spec#*:}',
    '    _hf="$_hh/$_hrel"',
    '    [ -f "$_hf" ] || continue',
    '    HIST_FILES=$((HIST_FILES + 1))',
    '    if [ ! -r "$_hf" ]; then',
    "      printf 'H %s %s denied %s\\n' \"$_hu\" \"$_hsh\" \"$_hf\"",
    '      continue',
    '    fi',
    '    _hchunk=$(tail -n 120 "$_hf" 2>/dev/null | cut -c 1-300)',
    "    _hbytes=$(printf '%s\\n' \"$_hchunk\" | wc -c | tr -d ' ')",
    '    if [ "$_hbytes" -gt "$HIST_LEFT" ]; then',
    "      _hchunk=$(printf '%s\\n' \"$_hchunk\" | tail -c \"$HIST_LEFT\" | sed '1d')",
    "      _hbytes=$(printf '%s\\n' \"$_hchunk\" | wc -c | tr -d ' ')",
    '    fi',
    '    HIST_LEFT=$((HIST_LEFT - _hbytes))',
    "    printf 'H %s %s ok %s\\n' \"$_hu\" \"$_hsh\" \"$_hf\"",
    "    printf '%s\\n' \"$_hchunk\" | sed 's/^/>/'",
    '  done',
    '}',
    'hist_scan "$(id -un 2>/dev/null)" "$HOME"',
    'hist_scan root /root',
    'for _hd in /home/* /Users/* /var/home/*; do',
    '  [ -d "$_hd" ] || continue',
    '  [ "$HIST_FILES" -lt 16 ] || break',
    '  hist_scan "${_hd##*/}" "$_hd"',
    'done'
  ]
}

/**
 * One command for both platforms.
 *
 * The Windows branch is chosen by `uname -s`, which Git Bash/MSYS reports as
 * `MINGW64_NT-…`/`MSYS_NT-…`; `$OS` is a second signal in case `uname` is
 * missing. On Windows the base64 is handed to PowerShell with
 * `-EncodedCommand`, and `MSYS2_ARG_CONV_EXCL` stops MSYS from rewriting an
 * argument that merely contains a slash.
 */
export function buildLoginHistoryCommand(): string {
  const encoded = Buffer.from(WINDOWS_LOGIN_PS_SCRIPT, 'utf16le').toString('base64')
  const winLines = [
    "PS=''",
    "if command -v powershell.exe >/dev/null 2>&1; then PS='powershell.exe'",
    "elif command -v pwsh.exe >/dev/null 2>&1; then PS='pwsh.exe'",
    "elif [ -x /c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ]; then PS='/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'",
    'fi',
    'if [ -n "$PS" ]; then',
    `  OUT=$(MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' "$PS" -NoProfile -NonInteractive -EncodedCommand ${encoded} 2>/dev/null)`,
    `  if [ -n "$OUT" ]; then printf '%s\\n' "$OUT"; else echo '${NO_POWERSHELL}'; fi`,
    'else',
    `  echo '${NO_POWERSHELL}'`,
    'fi'
  ]
  const posixLines = posixScriptLines()
  return [
    'case "$(uname -s 2>/dev/null):$OS" in',
    '  MINGW*|MSYS*|CYGWIN*|*:Windows_NT)',
    ...winLines.map((l) => `    ${l}`),
    '    ;;',
    '  *)',
    ...posixLines.map((l) => `    ${l}`),
    '    ;;',
    'esac'
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** One string from the host, made safe to render and bounded. */
function text(s: string, max = 120): string {
  return s.replace(/\p{Cc}/gu, ' ').trim().slice(0, max)
}

function parseTzOffset(raw: string | null | undefined): number | null {
  if (!raw) return null
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const mins = Number(m[2]) * 60 + Number(m[3])
  if (mins > 16 * 60) return null
  return m[1] === '-' ? -mins : mins
}

function parseDurationSeconds(raw: string): number | null {
  const m = /^(?:(\d+)\+)?(\d{1,4}):(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const days = m[1] ? Number(m[1]) : 0
  return days * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60
}

interface HostClock {
  tzOffsetMinutes: number | null
  hostNow: number | null
  hostYear: number | null
}

interface DateParts {
  year: number | null
  month: number
  day: number
  hour: number
  minute: number
  second: number
  offsetMinutes: number | null
}

const DATE_SOURCE =
  '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s+[+-]\\d{4})?(?:\\s+\\d{4})?'

function findDates(line: string): { index: number; text: string }[] {
  const re = new RegExp(DATE_SOURCE, 'g')
  const out: { index: number; text: string }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    out.push({ index: m.index, text: m[0] })
    if (m.index === re.lastIndex) re.lastIndex++
  }
  return out
}

function parseDateParts(raw: string): DateParts | null {
  const m =
    /^([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+([+-]\d{4}))?(?:\s+(\d{4}))?$/.exec(
      raw.trim()
    )
  if (!m) return null
  const month = MONTHS.indexOf(m[2].toLowerCase())
  if (month === -1) return null
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6] ?? '0')
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null
  return {
    year: m[8] ? Number(m[8]) : null,
    month,
    day,
    hour,
    minute,
    second,
    offsetMinutes: m[7] ? parseTzOffset(m[7]) : null
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatYmdHms(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): string {
  return `${String(year).padStart(4, '0')}-${pad2(month + 1)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`
}

function formatMsInOffset(ms: number, offsetMinutes: number | null): string | null {
  if (offsetMinutes === null) return null
  const d = new Date(ms + offsetMinutes * 60_000)
  return formatYmdHms(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds()
  )
}

interface ResolvedDate {
  /** Epoch ms when the host offset was known; null otherwise. */
  ms: number | null
  /** Host wall-clock time as YYYY-MM-DD HH:mm:ss — never an English month. */
  text: string
  offsetMinutes: number | null
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/**
 * Resolve a date printed by the host into YYYY-MM-DD HH:mm:ss and an instant.
 *
 * `last`, `lastb`, `lastlog` and `who` print English weekday and month names.
 * The panel shows the host's wall-clock time in numeric form instead: the
 * offset converts the printed wall clock to an instant for sorting/durations
 * and back for display, so a remote host in another timezone still reads the
 * time that host wrote into its own log.
 *
 * Short dates carry no year (from `last` without -F, or `who`). They take the
 * host's current year, stepping back one year when the result would be in the
 * future — a login from 31 December read on 1 January belongs to last year.
 */
function resolveDate(parts: DateParts, clock: HostClock): ResolvedDate | null {
  const offset = parts.offsetMinutes ?? clock.tzOffsetMinutes
  let year = parts.year ?? clock.hostYear
  if (year === null) return null
  const compute = (y: number): number | null =>
    offset === null
      ? null
      : Date.UTC(y, parts.month, parts.day, parts.hour, parts.minute, parts.second) - offset * 60_000
  let ms = compute(year)
  if (parts.year === null && clock.hostNow !== null) {
    const hostLocalNow = clock.hostNow + (offset ?? 0) * 60_000
    const wall = Date.UTC(year, parts.month, parts.day, parts.hour, parts.minute, parts.second)
    if (wall > hostLocalNow + 86_400_000) {
      year -= 1
      ms = compute(year)
    }
  }
  const wallText = formatYmdHms(year, parts.month, parts.day, parts.hour, parts.minute, parts.second)
  const text = (ms !== null ? formatMsInOffset(ms, offset) : null) ?? wallText
  return {
    ms: ms !== null && Number.isFinite(ms) ? ms : null,
    text,
    offsetMinutes: offset,
    year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second
  }
}

const ISO_DATE_RE = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/

function findIsoDate(line: string): { index: number; text: string } | null {
  const m = ISO_DATE_RE.exec(line)
  return m ? { index: m.index, text: m[0] } : null
}

function parseIsoDateMs(raw: string, clock: HostClock): number | null {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      raw.trim()
    )
  if (!m) {
    const t = Date.parse(raw)
    return Number.isFinite(t) ? t : null
  }
  const frac = m[7] ? Number((m[7] + '000').slice(0, 3)) : 0
  let ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0'), frac)
  if (m[8] && m[8] !== 'Z') {
    const off = parseTzOffset(m[8].replace(':', ''))
    if (off === null) return null
    ms -= off * 60_000
  } else if (!m[8]) {
    // No zone on the row: the host's clock is the only offset we have.
    const off = clock.tzOffsetMinutes
    if (off === null) return null
    ms -= off * 60_000
  }
  return Number.isFinite(ms) ? ms : null
}

/** ISO-ish date/time with at least HH:mm; seconds default to 00. */
function formatIsoText(raw: string): string {
  const t = raw.trim()
  if (!t) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(t)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] ?? '00'}` : text(t, 64)
}

// ---------------------------------------------------------------------------
// POSIX parsers
// ---------------------------------------------------------------------------

function section(output: string, name: string): string {
  const mark = MARK(name)
  // Markers are matched as WHOLE LINES, not as substrings: a command in `w`
  // (or a username on a hostile host) could otherwise contain a marker and
  // truncate the section that follows it.
  const lines = output.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === mark) {
      start = i + 1
      break
    }
  }
  if (start === -1) return ''
  let end = lines.length
  for (let i = start; i < lines.length; i++) {
    const line = lines[i].trim()
    if (SECTION_NAMES.some((other) => other !== name && line === MARK(other))) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n').trimEnd()
}

function classifyState(stateWord: string, detail: string): LoginSourceState {
  const word = stateWord.trim().toLowerCase()
  if (word === 'ok') return 'ok'
  if (word === 'no-tool') return 'no-tool'
  if (word === 'absent') return 'absent'
  if (word === 'denied') return 'denied'
  if (word === 'unsupported') return 'unsupported'
  if (/no such file|not found|does not exist/i.test(detail)) return 'absent'
  if (/permission denied|operation not permitted|access denied|not permitted|not authorized/i.test(detail)) {
    return 'denied'
  }
  return 'error'
}

function readSourceState(output: string, name: string, limit: number): LoginSourceStatus {
  const raw = section(output, `${name}_STATE`)
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
  const word = lines[0] ?? ''
  const totalLine = lines.find((l) => /^TOTAL\s+\d+/.test(l))
  const total = totalLine ? Number(totalLine.slice(6)) : null
  const detail = lines
    .slice(1)
    .filter((l) => !/^TOTAL\s/.test(l))
    .join(' ')
    .slice(0, 300)
  const state = classifyState(word, detail)
  return {
    state,
    detail: state === 'error' && detail === '' ? 'the host returned no status for this probe' : detail,
    total,
    truncated: total !== null && total > limit
  }
}

interface RawLastRow {
  user: string
  tty: string
  from: string
  kind: LoginRecord['kind'] | 'failed'
  loginAt: string
  loginMs: number | null
  logoutAt: string | null
  logoutMs: number | null
  status: string
  active: boolean
  durationSec: number | null
}

function parseLastLine(line: string, clock: HostClock, mode: 'wtmp' | 'btmp'): RawLastRow | null {
  const dates = findDates(line)
  if (dates.length === 0) return null
  const first = dates[0]
  const prefix = line.slice(0, first.index).trim()
  const tokens = prefix.split(/\s+/).filter(Boolean)
  if (tokens.length < 2) return null
  const userRaw = tokens[0]
  const lower = userRaw.toLowerCase()
  let kind: RawLastRow['kind'] = mode === 'btmp' ? 'failed' : 'login'
  let tty = ''
  let from = ''
  if (mode === 'wtmp' && (lower === 'reboot' || lower === 'shutdown')) {
    kind = lower
    const sys = /^(?:reboot|shutdown)\s+(system\s+(?:boot|down))\s*(.*)$/i.exec(prefix)
    if (sys) {
      tty = sys[1]
      from = sys[2]
    } else {
      tty = tokens.slice(1).join(' ')
    }
  } else if (mode === 'wtmp' && lower === 'runlevel') {
    kind = 'runlevel'
    const rl = /^runlevel\s+(\([^)]*\))\s*(.*)$/i.exec(prefix)
    if (rl) {
      tty = rl[1]
      from = rl[2]
    } else {
      tty = tokens.slice(1).join(' ')
    }
  } else {
    tty = tokens[1] ?? ''
    from = tokens.slice(2).join(' ')
  }
  // `last -i` puts 0.0.0.0 in the host column of reboot/shutdown rows (it
  // replaces the kernel string that normally sits there). It is not an address
  // anybody logged in from, so it is dropped rather than shown.
  if (kind !== 'login' && kind !== 'failed' && /^(?:0\.0\.0\.0|::|-)$/.test(from)) from = ''
  if (from === '-') from = ''

  const loginParts = parseDateParts(first.text)
  const loginResolved = loginParts ? resolveDate(loginParts, clock) : null
  const loginAt = loginResolved?.text ?? text(first.text, 64)
  const loginMs = loginResolved?.ms ?? null

  let logoutAt: string | null = null
  let logoutMs: number | null = null
  let tail: string
  if (dates.length > 1) {
    const second = dates[1]
    const secondParts = parseDateParts(second.text)
    const secondResolved = secondParts ? resolveDate(secondParts, clock) : null
    logoutAt = secondResolved?.text ?? text(second.text, 64)
    logoutMs = secondResolved?.ms ?? null
    const last = dates[dates.length - 1]
    tail = line.slice(last.index + last.text.length).trim()
  } else {
    tail = line.slice(first.index + first.text.length).trim()
    // Without -F, `last` prints a logout as a bare time after a dash:
    // "Sun Dec 20 23:32 - 23:33  (00:00)". A time earlier than the login time
    // crossed midnight.
    const shortLogout = /^-\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\b/.exec(tail)
    if (shortLogout && loginResolved) {
      const hour = Number(shortLogout[1])
      const minute = Number(shortLogout[2])
      const second = Number(shortLogout[3] ?? '0')
      if (hour <= 23 && minute <= 59 && second <= 60) {
        const resolved = resolveDate(
          {
            year: loginResolved.year,
            month: loginResolved.month,
            day: loginResolved.day,
            hour,
            minute,
            second,
            offsetMinutes: loginResolved.offsetMinutes
          },
          clock
        )
        if (resolved) {
          logoutAt = resolved.text
          logoutMs = resolved.ms
          if (logoutMs !== null && loginMs !== null && logoutMs < loginMs) {
            logoutMs += 86_400_000
            logoutAt = formatMsInOffset(logoutMs, resolved.offsetMinutes) ?? logoutAt
          }
        }
      }
      tail = tail.slice(shortLogout[0].length).trim()
    }
  }

  let status = ''
  let active = false
  let durationSec: number | null = null
  const cleanTail = tail.replace(/^[-\s]+/, '').trim()
  if (/still logged in/i.test(cleanTail)) {
    active = true
    status = 'still logged in'
  } else if (/still running/i.test(cleanTail)) {
    active = true
    status = 'still running'
  } else if (/gone - no logout/i.test(cleanTail)) {
    status = 'gone - no logout'
  } else {
    const dur = /\(([^)]+)\)/.exec(cleanTail)
    if (dur) {
      status = dur[1].trim()
      durationSec = parseDurationSeconds(dur[1])
    } else if (cleanTail) {
      status = cleanTail
    }
  }
  // Timestamps are more precise than the printed duration (which is rounded to
  // whole minutes), so they win whenever both ends parsed.
  if (logoutMs !== null && loginMs !== null && logoutMs >= loginMs) {
    durationSec = Math.round((logoutMs - loginMs) / 1000)
  }
  if (active && durationSec === null && loginMs !== null && clock.hostNow !== null && clock.hostNow >= loginMs) {
    durationSec = Math.round((clock.hostNow - loginMs) / 1000)
  }

  return {
    user: text(userRaw, 64),
    tty: text(tty, 64),
    from: text(from, 128),
    kind,
    loginAt,
    loginMs,
    logoutAt,
    logoutMs,
    status: text(status, 80),
    active,
    durationSec
  }
}

function parseLastlogLine(line: string, clock: HostClock): AccountLastLogin | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  if (/^Username\b/i.test(trimmed)) return null
  if (/\*\*Never logged in\*\*/i.test(trimmed)) {
    const prefix = trimmed.replace(/\*\*Never logged in\*\*/i, '').trim()
    const tokens = prefix.split(/\s+/).filter(Boolean)
    const user = text(tokens[0] ?? '', 64)
    if (!user) return null
    return {
      user,
      tty: text(tokens[1] ?? '', 64),
      from: text(tokens.slice(2).join(' '), 128),
      at: null,
      atMs: null,
      never: true
    }
  }
  const date = findDates(trimmed)[0] ?? null
  if (!date) {
    const iso = findIsoDate(trimmed)
    if (!iso) return null
    const tokens = trimmed.slice(0, iso.index).trim().split(/\s+/).filter(Boolean)
    const user = text(tokens[0] ?? '', 64)
    if (!user) return null
    return {
      user,
      tty: text(tokens[1] ?? '', 64),
      from: text(tokens.slice(2).join(' '), 128),
      at: formatIsoText(iso.text),
      atMs: parseIsoDateMs(iso.text, clock),
      never: false
    }
  }
  const tokens = trimmed.slice(0, date.index).trim().split(/\s+/).filter(Boolean)
  const user = text(tokens[0] ?? '', 64)
  if (!user) return null
  const parts = parseDateParts(date.text)
  const resolved = parts ? resolveDate(parts, clock) : null
  return {
    user,
    tty: text(tokens[1] ?? '', 64),
    from: text(tokens.slice(2).join(' '), 128),
    at: resolved?.text ?? text(date.text, 64),
    atMs: resolved?.ms ?? null,
    never: false
  }
}

function parseWhoLine(line: string, clock: HostClock): OnlineSession | null {
  let user = ''
  let tty = ''
  let loginAt = ''
  let loginMs: number | null = null
  let rest = ''
  const iso = /^(\S+)\s+(\S+)\s+(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*(.*)$/.exec(line)
  if (iso) {
    user = iso[1]
    tty = iso[2]
    const resolved = resolveDate(
      {
        year: Number(iso[3]),
        month: Number(iso[4]) - 1,
        day: Number(iso[5]),
        hour: Number(iso[6]),
        minute: Number(iso[7]),
        second: Number(iso[8] ?? '0'),
        offsetMinutes: null
      },
      clock
    )
    loginAt = resolved?.text ?? `${iso[3]}-${iso[4]}-${iso[5]} ${iso[6]}:${iso[7]}:${iso[8] ?? '00'}`
    loginMs = resolved?.ms ?? null
    rest = iso[9]
  } else {
    const mon = /^(\S+)\s+(\S+)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2})\s*(.*)$/.exec(line)
    if (!mon) return null
    const month = MONTHS.indexOf(mon[3].toLowerCase())
    if (month === -1) return null
    user = mon[1]
    tty = mon[2]
    const resolved = resolveDate(
      {
        year: null,
        month,
        day: Number(mon[4]),
        hour: Number(mon[5]),
        minute: Number(mon[6]),
        second: 0,
        offsetMinutes: null
      },
      clock
    )
    loginAt = resolved?.text ?? `${mon[3]} ${mon[4]} ${mon[5]}:${mon[6]}`
    loginMs = resolved?.ms ?? null
    rest = mon[7]
  }

  let from = ''
  let mid = rest
  const fromMatch = /\(([^)]*)\)\s*$/.exec(rest)
  if (fromMatch) {
    from = fromMatch[1].trim()
    mid = rest.slice(0, fromMatch.index).trim()
  }
  let idle = ''
  let pid: number | null = null
  for (const tok of mid.split(/\s+/).filter(Boolean)) {
    if (!idle && /^(?:\d{1,4}:\d{2}|\.|old)$/i.test(tok)) {
      idle = tok
      continue
    }
    if (pid === null && /^\d+$/.test(tok)) {
      pid = Number(tok)
      continue
    }
  }
  return {
    user: text(user, 64),
    tty: text(tty, 64),
    from: text(from === '-' ? '' : from, 128),
    loginAt,
    loginMs,
    idle: text(idle, 16),
    pid,
    what: '',
    cpu: ''
  }
}

interface WInfo {
  from: string
  loginAt: string
  idle: string
  what: string
  cpu: string
}

function parseWLines(content: string): Map<string, WInfo> {
  const map = new Map<string, WInfo>()
  for (const raw of content.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^USER\b/i.test(line) || /^\d{1,2}:\d{2}:\d{2}\b/.test(line)) continue
    const tokens = line.split(/\s+/)
    if (tokens.length < 5) continue
    const [user, tty, from, login, ...rest] = tokens
    if (!/^(?:\d{1,2}:\d{2}|[A-Z][a-z]{2}\d{1,2})$/.test(login)) continue
    if (rest.length === 0) continue
    const idle = rest[0]
    let cpu = ''
    let what = ''
    if (rest.length >= 4) {
      // procps `w`: IDLE JCPU PCPU WHAT
      cpu = `${rest[1]} / ${rest[2]}`
      what = rest.slice(3).join(' ')
    } else {
      // BSD/macOS `w`: IDLE WHAT
      what = rest.slice(1).join(' ')
    }
    map.set(`${user}|${tty}`, {
      from: from === '-' ? '' : from,
      loginAt: login,
      idle,
      what,
      cpu
    })
  }
  return map
}

function mergeOnline(who: OnlineSession[], w: Map<string, WInfo>): OnlineSession[] {
  const seen = new Set<string>()
  const out: OnlineSession[] = []
  for (const s of who) {
    const key = `${s.user}|${s.tty}`
    seen.add(key)
    const extra = w.get(key)
    out.push(
      extra
        ? {
            ...s,
            idle: s.idle || extra.idle,
            what: text(extra.what, 240),
            cpu: extra.cpu
          }
        : s
    )
  }
  // If `who` failed or missed a session, `w` still knows about it.
  for (const [key, extra] of w) {
    if (seen.has(key)) continue
    const [user, tty] = key.split('|')
    out.push({
      user: text(user, 64),
      tty: text(tty, 64),
      from: text(extra.from, 128),
      loginAt: text(extra.loginAt, 64),
      loginMs: null,
      idle: text(extra.idle, 16),
      pid: null,
      what: text(extra.what, 240),
      cpu: extra.cpu
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Command history
// ---------------------------------------------------------------------------

const HISTORY_UNATTRIBUTED_MAX = 200
const HISTORY_COMMAND_MAX = 300

interface TimedHistoryEntry {
  user: string
  atMs: number
  at: string
  command: string
  source: string
}

interface UntimedHistoryEntry {
  user: string
  command: string
  source: string
}

interface UserHistory {
  shells: Set<string>
  untimed: boolean
  denied: boolean
  untimedCommands: UntimedHistoryEntry[]
}

interface ParsedShellHistory {
  timed: { sec: number; command: string }[]
  untimed: string[]
}

/** Epoch seconds from a history file, or null when outside 2000..2100. */
function historyEpochMs(sec: number): number | null {
  if (!Number.isFinite(sec) || !Number.isInteger(sec)) return null
  if (sec < 946684800 || sec > 4102444800) return null
  return sec * 1000
}

function hostTimeText(ms: number, clock: HostClock): string {
  return formatMsInOffset(ms, clock.tzOffsetMinutes ?? 0) ?? String(ms)
}

function parseBashHistoryLines(lines: string[]): ParsedShellHistory {
  const timed: ParsedShellHistory['timed'] = []
  const untimed: string[] = []
  let current: { sec: number; parts: string[] } | null = null
  let seenMarker = false
  const flush = (): void => {
    if (!current) return
    const command = current.parts.join(' ').trim()
    if (command) timed.push({ sec: current.sec, command })
    current = null
  }
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    const marker = /^#(\d{1,12})$/.exec(line)
    if (marker) {
      flush()
      current = { sec: Number(marker[1]), parts: [] }
      seenMarker = true
      continue
    }
    if (current) {
      if (line.trim() !== '') current.parts.push(line.trim())
    } else if (!seenMarker && line.trim() !== '') {
      untimed.push(line)
    }
  }
  flush()
  return { timed, untimed }
}

function parseZshHistoryLines(lines: string[]): ParsedShellHistory {
  const timed: ParsedShellHistory['timed'] = []
  const untimed: string[] = []
  let current: { sec: number; parts: string[] } | null = null
  const flush = (): void => {
    if (!current) return
    const command = current.parts.join(' ').trim()
    if (command) timed.push({ sec: current.sec, command })
    current = null
  }
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    const m = /^: (\d{1,12}):\d+;(.*)$/.exec(line)
    if (m) {
      flush()
      current = { sec: Number(m[1]), parts: m[2] ? [m[2]] : [] }
    } else if (current) {
      if (line.trim() !== '') current.parts.push(line.trim())
    } else if (line.trim() !== '') {
      untimed.push(line)
    }
  }
  flush()
  return { timed, untimed }
}

function unescapeFishHistory(s: string): string {
  return s.replace(/\\(.)/g, (_whole, ch: string) =>
    ch === 'n' ? '\n' : ch === '\\' ? '\\' : ch
  )
}

function parseFishHistoryLines(lines: string[]): ParsedShellHistory {
  const timed: ParsedShellHistory['timed'] = []
  const untimed: string[] = []
  let cmd: string | null = null
  let sec: number | null = null
  const flush = (): void => {
    if (cmd === null) return
    const command = unescapeFishHistory(cmd).trim()
    if (command) {
      if (sec !== null) timed.push({ sec, command })
      else untimed.push(command)
    }
    cmd = null
    sec = null
  }
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    const cmdMatch = /^- cmd: ?(.*)$/.exec(line)
    if (cmdMatch) {
      flush()
      cmd = cmdMatch[1]
      continue
    }
    if (cmd === null) continue
    const whenMatch = /^\s+when:\s*(\d{1,12})\s*$/.exec(line)
    if (whenMatch && sec === null) sec = Number(whenMatch[1])
  }
  flush()
  return { timed, untimed }
}

interface RawHistoryFile {
  user: string
  shell: string
  state: 'ok' | 'denied'
  lines: string[]
}

function parseHistoryFiles(raw: string): RawHistoryFile[] {
  const files: RawHistoryFile[] = []
  let current: RawHistoryFile | null = null
  for (const line of raw.split('\n')) {
    if (line.startsWith('H ')) {
      const rest = line.slice(2)
      const a = rest.indexOf(' ')
      const b = a === -1 ? -1 : rest.indexOf(' ', a + 1)
      const c = b === -1 ? -1 : rest.indexOf(' ', b + 1)
      if (a === -1 || b === -1 || c === -1) continue
      current = {
        user: text(rest.slice(0, a), 64),
        shell: text(rest.slice(a + 1, b), 16).toLowerCase(),
        state: rest.slice(b + 1, c) === 'ok' ? 'ok' : 'denied',
        lines: []
      }
      files.push(current)
    } else if (current && line.startsWith('>')) {
      current.lines.push(line.slice(1))
    }
  }
  return files
}

function parseShellHistory(
  raw: string,
  clock: HostClock
): { entries: TimedHistoryEntry[]; users: Map<string, UserHistory> } {
  const entries: TimedHistoryEntry[] = []
  const users = new Map<string, UserHistory>()
  const ensure = (user: string): UserHistory => {
    let meta = users.get(user)
    if (!meta) {
      meta = { shells: new Set(), untimed: false, denied: false, untimedCommands: [] }
      users.set(user, meta)
    }
    return meta
  }
  for (const file of parseHistoryFiles(raw)) {
    if (!file.user) continue
    const meta = ensure(file.user)
    if (file.state === 'denied') {
      meta.denied = true
      continue
    }
    if (!file.shell) continue
    meta.shells.add(file.shell)
    const parsed =
      file.shell === 'bash'
        ? parseBashHistoryLines(file.lines)
        : file.shell === 'zsh'
          ? parseZshHistoryLines(file.lines)
          : file.shell === 'fish'
            ? parseFishHistoryLines(file.lines)
            : null
    if (!parsed) continue
    for (const item of parsed.timed) {
      const atMs = historyEpochMs(item.sec)
      const command = text(item.command, HISTORY_COMMAND_MAX)
      if (atMs === null || !command) continue
      entries.push({
        user: file.user,
        atMs,
        at: hostTimeText(atMs, clock),
        command,
        source: file.shell
      })
    }
    if (parsed.untimed.length > 0) {
      meta.untimed = true
      for (const item of parsed.untimed) {
        const command = text(item, HISTORY_COMMAND_MAX)
        if (!command) continue
        meta.untimedCommands.push({ user: file.user, command, source: file.shell })
      }
      if (meta.untimedCommands.length > HISTORY_UNATTRIBUTED_MAX) {
        meta.untimedCommands = meta.untimedCommands.slice(-HISTORY_UNATTRIBUTED_MAX)
      }
    }
  }
  return { entries, users }
}

/**
 * Build the flat command list.
 *
 * Every timestamped entry is kept, matched to the most recent login of that
 * user whose window contains it when one exists (a command before every login
 * or outside every window is still shown, just unmatched). Untimestamped
 * entries are kept as unmatched too. The most recent login is the best guess
 * when a user has two sessions open at once, and a record whose logout was
 * never recorded keeps absorbing until a newer login starts.
 *
 * IDs are stable hashes of the record's fields, so a local deletion still
 * matches the same entry after the next refresh.
 */
function buildCommandRecords(
  records: LoginRecord[],
  entries: TimedHistoryEntry[],
  untimed: UntimedHistoryEntry[],
  hostNow: number | null,
  userKey: (user: string) => string
): CommandRecord[] {
  const windows = new Map<string, { rec: LoginRecord; loginMs: number; endMs: number | null }[]>()
  for (const r of records) {
    if (r.kind !== 'login' || !r.user || r.loginMs === null) continue
    const key = userKey(r.user)
    let list = windows.get(key)
    if (!list) {
      list = []
      windows.set(key, list)
    }
    list.push({ rec: r, loginMs: r.loginMs, endMs: r.logoutMs ?? (r.active ? hostNow : null) })
  }
  for (const list of windows.values()) list.sort((a, b) => a.loginMs - b.loginMs)

  const out: Omit<CommandRecord, 'id'>[] = []
  for (const entry of entries) {
    const rows = windows.get(userKey(entry.user))
    let match: LoginRecord | null = null
    if (rows) {
      let matchLogin = -Infinity
      for (const w of rows) {
        if (w.loginMs > entry.atMs) break
        if (w.endMs !== null && entry.atMs > w.endMs) continue
        if (w.loginMs >= matchLogin) {
          match = w.rec
          matchLogin = w.loginMs
        }
      }
    }
    out.push({
      user: entry.user,
      at: entry.at,
      atMs: entry.atMs,
      command: entry.command,
      source: entry.source,
      matched: match !== null,
      ...(match
        ? {
            loginAt: match.loginAt,
            ...(match.tty ? { tty: match.tty } : {}),
            ...(match.from ? { from: match.from } : {})
          }
        : {})
    })
  }
  for (const item of untimed) {
    out.push({
      user: item.user,
      at: null,
      atMs: null,
      command: item.command,
      source: item.source,
      matched: false
    })
  }
  out.sort((a, b) => {
    if (a.atMs !== null && b.atMs !== null) return b.atMs - a.atMs
    if (a.atMs !== null) return -1
    if (b.atMs !== null) return 1
    return a.user.localeCompare(b.user) || a.source.localeCompare(b.source)
  })
  const occurrences = new Map<string, number>()
  return out.map((item) => {
    const tuple = JSON.stringify([item.user, item.atMs, item.source, item.command])
    const occurrence = occurrences.get(tuple) ?? 0
    occurrences.set(tuple, occurrence + 1)
    return {
      ...item,
      id: stableHash(['cmd', item.user, item.atMs, item.source, occurrence, item.command])
    }
  })
}

function summarizeCommandHistory(users: Map<string, UserHistory>): CommandHistorySummary {
  const shells = new Set<string>()
  let untimed = false
  let denied = false
  for (const meta of users.values()) {
    for (const s of meta.shells) shells.add(s)
    if (meta.untimed) untimed = true
    if (meta.denied) denied = true
  }
  return { shells: [...shells].sort(), untimed, denied }
}

function parseMeta(content: string): HostClock {
  let tzOffsetMinutes: number | null = null
  let hostNow: number | null = null
  let hostYear: number | null = null
  for (const raw of content.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const sp = line.indexOf(' ')
    const key = sp === -1 ? line : line.slice(0, sp)
    const value = sp === -1 ? '' : line.slice(sp + 1).trim()
    if (key === 'TZ') tzOffsetMinutes = parseTzOffset(value)
    else if (key === 'NOW') {
      const n = Number(value)
      if (Number.isFinite(n) && n > 0) hostNow = n * 1000
    } else if (key === 'YEAR') {
      const n = Number(value)
      if (Number.isFinite(n) && n >= 1970 && n <= 9999) hostYear = n
    }
  }
  if (hostYear === null && hostNow !== null) hostYear = new Date(hostNow).getUTCFullYear()
  return { tzOffsetMinutes, hostNow, hostYear }
}

function sortByTimeDesc<T>(items: T[], getMs: (item: T) => number | null): void {
  let any = false
  for (const item of items) {
    if (getMs(item) !== null) {
      any = true
      break
    }
  }
  if (!any) return
  items.sort((a, b) => {
    const am = getMs(a)
    const bm = getMs(b)
    if (am === null && bm === null) return 0
    if (am === null) return 1
    if (bm === null) return -1
    return bm - am
  })
}

function pickOnlineSource(who: LoginSourceStatus, w: LoginSourceStatus): LoginSourceStatus {
  if (who.state === 'ok') return who
  if (w.state === 'ok') return { ...w, detail: w.detail || 'w' }
  if (who.state === 'no-tool' && w.state === 'no-tool') return who
  if (who.state === 'error') return who
  if (w.state === 'error') return w
  return who
}

/** The date in a `wtmp begins …` / `btmp begins …` sentence, as YYYY-MM-DD HH:mm:ss. */
function windowTimestamp(line: string, clock: HostClock): string {
  const date = findDates(line)[0]
  if (date) {
    const parts = parseDateParts(date.text)
    const resolved = parts ? resolveDate(parts, clock) : null
    if (resolved) return resolved.text
  }
  const iso = findIsoDate(line)
  if (iso) return formatIsoText(iso.text)
  return text(line, 160)
}

function parsePosixHistory(output: string): LoginHistoryInfo {
  const clock = parseMeta(section(output, 'META'))

  const wtmp = section(output, 'WTMP')
  const historySource = readSourceState(output, 'WTMP', LOGIN_HISTORY_LIMITS.history)
  const records: LoginRecord[] = []
  let historyWindow: string | null = null
  for (const raw of wtmp.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^wtmp begins/i.test(line)) {
      historyWindow = windowTimestamp(line, clock)
      continue
    }
    const row = parseLastLine(line, clock, 'wtmp')
    if (!row || row.kind === 'failed') continue
    records.push({
      kind: row.kind,
      user: row.user,
      tty: row.tty,
      from: row.from,
      loginAt: row.loginAt,
      loginMs: row.loginMs,
      logoutAt: row.logoutAt,
      logoutMs: row.logoutMs,
      status: row.status,
      active: row.active,
      durationSec: row.durationSec
    })
  }
  sortByTimeDesc(records, (r) => r.loginMs)

  const btmp = section(output, 'BTMP')
  const failedSource = readSourceState(output, 'BTMP', LOGIN_HISTORY_LIMITS.failed)
  const failed: FailedLoginRecord[] = []
  let failedWindow: string | null = null
  for (const raw of btmp.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^btmp begins/i.test(line)) {
      failedWindow = windowTimestamp(line, clock)
      continue
    }
    const row = parseLastLine(line, clock, 'btmp')
    if (!row) continue
    failed.push({
      user: row.user,
      tty: row.tty,
      from: row.from,
      at: row.loginAt,
      atMs: row.loginMs
    })
  }
  sortByTimeDesc(failed, (f) => f.atMs)

  const lastlog = section(output, 'LASTLOG')
  const accountsSource = readSourceState(output, 'LASTLOG', LOGIN_HISTORY_LIMITS.accounts)
  const accounts: AccountLastLogin[] = []
  for (const raw of lastlog.split('\n')) {
    const row = parseLastlogLine(raw, clock)
    if (row) accounts.push(row)
  }
  accounts.sort(
    (a, b) =>
      Number(a.never) - Number(b.never) ||
      (b.atMs ?? 0) - (a.atMs ?? 0) ||
      a.user.localeCompare(b.user)
  )

  const whoSource = readSourceState(output, 'WHO', LOGIN_HISTORY_LIMITS.online)
  const wSource = readSourceState(output, 'W', LOGIN_HISTORY_LIMITS.online)
  const whoRows: OnlineSession[] = []
  for (const raw of section(output, 'WHO').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const parsed = parseWhoLine(line, clock)
    if (parsed) whoRows.push(parsed)
  }
  const wRows = parseWLines(section(output, 'W'))
  const online = mergeOnline(whoRows, wRows)
  sortByTimeDesc(online, (s) => s.loginMs)

  const history = parseShellHistory(section(output, 'HIST'), clock)
  const untimedCommands: UntimedHistoryEntry[] = []
  for (const meta of history.users.values()) untimedCommands.push(...meta.untimedCommands)
  const commands = buildCommandRecords(
    records,
    history.entries,
    untimedCommands,
    clock.hostNow,
    (u) => u
  )
  const commandsSummary = summarizeCommandHistory(history.users)

  return {
    platform: 'posix',
    records,
    failed,
    accounts,
    online,
    commands,
    commandsSummary,
    historyWindow,
    failedWindow,
    sources: {
      history: historySource,
      failed: failedSource,
      accounts: accountsSource,
      online: pickOnlineSource(whoSource, wSource)
    },
    tzOffsetMinutes: clock.tzOffsetMinutes,
    hostNow: clock.hostNow
  }
}

// ---------------------------------------------------------------------------
// Windows parsers
// ---------------------------------------------------------------------------

function asString(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''
}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  return v === null || v === undefined ? [] : [v]
}

function cleanValue(v: string): string {
  const t = v.trim()
  return t === '-' ? '' : t
}

function cleanAddress(v: string): string {
  const t = v.trim()
  if (!t || t === '-' || t === '::1' || t === '127.0.0.1') return t === '::1' || t === '127.0.0.1' ? t : ''
  return text(t, 128)
}

function parseIsoMs(raw: unknown): number | null {
  const s = asString(raw)
  if (!s) return null
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      s.trim()
    )
  if (m) {
    const frac = m[7] ? Number((m[7] + '000').slice(0, 3)) : 0
    let ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), frac)
    if (m[8] && m[8] !== 'Z') {
      const off = parseTzOffset(m[8].replace(':', ''))
      if (off === null) return null
      ms -= off * 60_000
    }
    return Number.isFinite(ms) ? ms : null
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

function splitDomain(full: string): { user: string; domain: string } {
  const at = full.indexOf('\\')
  if (at === -1) return { user: full, domain: '' }
  return { user: full.slice(at + 1), domain: full.slice(0, at) }
}

function isNoiseAccount(name: string): boolean {
  if (!name) return true
  if (/^(?:DWM-|UMFD-|Window Manager|Font Driver Host)/i.test(name)) return true
  if (/^(?:SYSTEM|LOCAL SERVICE|NETWORK SERVICE|ANONYMOUS LOGON)$/i.test(name)) return true
  if (name.endsWith('$')) return true
  return false
}

function windowsSourceState(
  status: unknown,
  detail: string,
  total: number | null,
  truncated: boolean
): LoginSourceStatus {
  const s = asString(status).trim().toLowerCase()
  const d = text(detail, 300)
  if (s === 'ok' || s === '') return { state: 'ok', detail: '', total, truncated }
  if (s === 'denied') return { state: 'denied', detail: d, total, truncated }
  if (s === 'no-tool') return { state: 'no-tool', detail: d, total, truncated }
  if (/no events/i.test(d)) return { state: 'ok', detail: '', total, truncated }
  const denied = /unauthorized|access is denied|denied|privilege|permission|未经授权|拒绝访问|权限/i.test(d)
  return { state: denied ? 'denied' : 'error', detail: d, total, truncated }
}

function windowsUnavailable(detail: string): LoginHistoryInfo {
  const source: LoginSourceStatus = {
    state: 'no-tool',
    detail: text(detail, 300),
    total: null,
    truncated: false
  }
  return {
    platform: 'windows',
    records: [],
    failed: [],
    accounts: [],
    online: [],
    commands: [],
    commandsSummary: { shells: [], untimed: false, denied: false },
    historyWindow: null,
    failedWindow: null,
    sources: {
      history: source,
      failed: source,
      accounts: { state: 'unsupported', detail: '', total: null, truncated: false },
      online: source
    },
    tzOffsetMinutes: null,
    hostNow: null
  }
}

function parseWindowsHistory(raw: unknown): LoginHistoryInfo {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const hostNow = parseIsoMs(r.generatedAt)
  const sessionsRaw = asArray(r.sessions)
  const online: OnlineSession[] = []
  const onlineSids = new Set<string>()
  for (const item of sessionsRaw) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    const full = asString(s.user)
    if (!full) continue
    const id = cleanValue(asString(s.id))
    if (id) onlineSids.add(id)
    const { user, domain } = splitDomain(full)
    if (isNoiseAccount(user)) continue
    const start = asString(s.start)
    const auth = cleanValue(asString(s.auth))
    online.push({
      user: text(user, 64),
      tty: '',
      from: '',
      loginAt: formatIsoText(start),
      loginMs: parseIsoMs(start),
      idle: '',
      pid: null,
      what: '',
      cpu: '',
      detail: {
        logonType: asNumber(s.type),
        ...(domain ? { domain: text(domain, 64) } : {}),
        ...(auth ? { auth: text(auth, 64) } : {}),
        ...(id ? { sessionId: text(id, 32) } : {})
      }
    })
  }
  sortByTimeDesc(online, (s) => s.loginMs)

  const eventsRaw = asArray(r.events)
  const logoffs = (r.logoffs && typeof r.logoffs === 'object' ? r.logoffs : {}) as Record<string, unknown>
  const records: LoginRecord[] = []
  const failed: FailedLoginRecord[] = []
  for (const item of eventsRaw) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    const id = asNumber(e.id)
    const userRaw = cleanValue(asString(e.user))
    const domain = cleanValue(asString(e.domain))
    const type = asNumber(e.type)
    const ip = cleanAddress(asString(e.ip))
    const ws = cleanValue(asString(e.ws))
    const auth = cleanValue(asString(e.auth))
    const proc = cleanValue(asString(e.proc))
    const sid = cleanValue(asString(e.sid))
    const time = asString(e.time)
    const at = formatIsoText(time)
    const atMs = parseIsoMs(time)
    const detail: LogonDetail = {
      logonType: type,
      ...(domain ? { domain: text(domain, 64) } : {}),
      ...(auth ? { auth: text(auth, 64) } : {}),
      ...(proc ? { process: text(proc, 240) } : {}),
      ...(ws ? { workstation: text(ws, 96) } : {}),
      ...(sid ? { sessionId: text(sid, 32) } : {})
    }
    if (id === 4625) {
      const failure = [asString(e.status), asString(e.sub), asString(e.reason)]
        .map(cleanValue)
        .filter(Boolean)
        .join(' ')
      failed.push({
        user: text(userRaw, 64),
        tty: '',
        from: ip,
        at,
        atMs,
        detail: { ...detail, ...(failure ? { failure: text(failure, 120) } : {}) }
      })
    } else if (id === 4624) {
      const logoffRaw = sid ? asString(logoffs[sid]) : ''
      const logoutMs = parseIsoMs(logoffRaw)
      const active = !!sid && onlineSids.has(sid)
      const durationSec =
        logoutMs !== null && atMs !== null && logoutMs >= atMs
          ? Math.round((logoutMs - atMs) / 1000)
          : active && atMs !== null && hostNow !== null && hostNow >= atMs
            ? Math.round((hostNow - atMs) / 1000)
            : null
      records.push({
        kind: 'login',
        user: text(userRaw, 64),
        tty: '',
        from: ip,
        loginAt: at,
        loginMs: atMs,
        logoutAt: logoffRaw ? formatIsoText(logoffRaw) : null,
        logoutMs,
        status: '',
        active,
        durationSec,
        detail
      })
    }
  }
  sortByTimeDesc(records, (rec) => rec.loginMs)
  sortByTimeDesc(failed, (f) => f.atMs)

  const commandEntries: TimedHistoryEntry[] = []
  for (const item of asArray(r.processes)) {
    if (!item || typeof item !== 'object') continue
    const p = item as Record<string, unknown>
    const user = cleanValue(asString(p.user))
    if (!user || isNoiseAccount(user)) continue
    const time = asString(p.time)
    const atMs = parseIsoMs(time)
    const command = text(asString(p.cmd), HISTORY_COMMAND_MAX)
    if (atMs === null || !command) continue
    commandEntries.push({
      user,
      atMs,
      at: formatIsoText(time),
      command,
      source: 'windows'
    })
  }
  const processSource = windowsSourceState(
    r.processStatus,
    asString(r.processDetail),
    null,
    false
  )
  const commands = buildCommandRecords(records, commandEntries, [], hostNow, (u) =>
    u.toLowerCase()
  )
  const commandsSummary: CommandHistorySummary = {
    shells: [],
    untimed: false,
    denied: processSource.state === 'denied'
  }

  const scanned = asNumber(r.scanned)
  const security = windowsSourceState(
    r.securityStatus,
    asString(r.securityDetail),
    scanned ?? eventsRaw.length,
    r.truncated === true
  )
  const sessions = windowsSourceState(r.sessionsStatus, asString(r.sessionsDetail), online.length, false)
  const securityDetail = security.state === 'ok' ? 'Windows Security log' : security.detail
  return {
    platform: 'windows',
    records,
    failed,
    accounts: [],
    online,
    commands,
    commandsSummary,
    historyWindow: null,
    failedWindow: null,
    sources: {
      history: { ...security, detail: securityDetail },
      failed: { ...security, detail: securityDetail },
      accounts: { state: 'unsupported', detail: '', total: null, truncated: false },
      online: sessions
    },
    tzOffsetMinutes: null,
    hostNow
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Parse one login-history read.
 *
 * POSIX output starts with the META marker. Windows output is the JSON object
 * the PowerShell collector printed; it is located between the first `{` and
 * the last `}` because PowerShell can put its own CLIXML framing around a
 * stream on some hosts.
 */
export function parseLoginHistory(output: string): LoginHistoryInfo | { error: string } {
  const clean = output.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  if (clean.split('\n').some((line) => line.trim() === MARK('META'))) return parsePosixHistory(clean)
  if (clean.includes(NO_POWERSHELL)) {
    return windowsUnavailable('PowerShell was not found on this host')
  }
  const start = clean.indexOf('{')
  const end = clean.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return parseWindowsHistory(JSON.parse(clean.slice(start, end + 1)) as unknown)
    } catch {
      // Fall through to the error below rather than inventing an empty answer.
    }
  }
  const firstLine = clean
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '')
  return { error: firstLine ? text(firstLine, 200) : 'the host returned no login history' }
}
