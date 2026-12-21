import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from './atomicWrite'
import type { LoginHistorySuppression } from '../../shared/loginHistory'

// Locally deleted login/command records.
//
// The login history card reads the host's own files every time it is opened.
// "Delete" here therefore means hidden from this app's view: the host's
// wtmp/btmp/lastlog, Windows Security log and shell history files are never
// modified. Rewriting a host's audit trail from a client is not a safe default,
// and on Windows a single Security event cannot be removed at all. What is
// stored is the stable opaque identity of each deleted record (never the IP,
// username or command text), keyed by the host the record came from.

const FILE = 'lanifshell-login-history.json'
const MAX_RECORDS_PER_HOST = 3000
const MAX_COMMANDS_PER_HOST = 5000
const MAX_HOSTS = 100
const MAX_KEY_LENGTH = 128
const MAX_HOST_KEY_LENGTH = 512

interface Store {
  [hostKey: string]: LoginHistorySuppression
}

let cache: Store | null = null

function storePath(): string {
  return join(app.getPath('userData'), FILE)
}

function validKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const key = item.trim()
    if (!key || key.length > MAX_KEY_LENGTH) continue
    if (!out.includes(key)) out.push(key)
  }
  return out
}

function sanitizeHost(value: unknown): LoginHistorySuppression {
  const o = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  return {
    records: validKeys(o.records).slice(-MAX_RECORDS_PER_HOST),
    commands: validKeys(o.commands).slice(-MAX_COMMANDS_PER_HOST)
  }
}

function load(): Store {
  if (cache) return cache
  const out: Store = {}
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>
      for (const key of Object.keys(record).slice(-MAX_HOSTS)) {
        if (!key || key.length > MAX_HOST_KEY_LENGTH) continue
        out[key] = sanitizeHost(record[key])
      }
    }
  } catch {
    /* no file yet or unreadable: start empty rather than failing the panel */
  }
  cache = out
  return out
}

function save(store: Store): void {
  const keys = Object.keys(store)
  if (keys.length > MAX_HOSTS) {
    for (const key of keys.slice(0, keys.length - MAX_HOSTS)) delete store[key]
  }
  atomicWriteFileSync(storePath(), JSON.stringify(store), 0o600)
}

/** Stable per-host key for the suppression list. */
export function loginHistoryHostKey(target: unknown): string {
  const c = (typeof target === 'object' && target !== null ? target : {}) as Record<string, unknown>
  if (c.local === true) return 'local'
  const host = typeof c.host === 'string' ? c.host.trim().toLowerCase() : ''
  const port = typeof c.port === 'number' || typeof c.port === 'string' ? String(c.port) : ''
  if (host) return `ssh:${host}:${port}`
  const serverId = typeof c.serverId === 'string' ? c.serverId : ''
  return serverId ? `server:${serverId}` : ''
}

export function getLoginHistorySuppression(hostKey: string): LoginHistorySuppression {
  if (!hostKey) return { records: [], commands: [] }
  const entry = load()[hostKey]
  return entry
    ? { records: [...entry.records], commands: [...entry.commands] }
    : { records: [], commands: [] }
}

export function suppressLoginHistory(
  hostKey: string,
  payload: unknown
): { ok: boolean; error?: string } {
  if (!hostKey) return { ok: false, error: 'unknown host' }
  const o = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  const records = validKeys(o.records)
  const commands = validKeys(o.commands)
  if (records.length === 0 && commands.length === 0) return { ok: true }
  const store = load()
  const prev = store[hostKey] ?? { records: [], commands: [] }
  const nextRecords = [...prev.records]
  for (const key of records) if (!nextRecords.includes(key)) nextRecords.push(key)
  const nextCommands = [...prev.commands]
  for (const key of commands) if (!nextCommands.includes(key)) nextCommands.push(key)
  store[hostKey] = {
    records: nextRecords.slice(-MAX_RECORDS_PER_HOST),
    commands: nextCommands.slice(-MAX_COMMANDS_PER_HOST)
  }
  try {
    save(store)
  } catch (e) {
    if (prev.records.length === 0 && prev.commands.length === 0) delete store[hostKey]
    else store[hostKey] = prev
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  return { ok: true }
}
