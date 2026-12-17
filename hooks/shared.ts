// Pure logic for the tidy plugin: config, command checks, reports, alerts.
// Nothing here touches the engine, so the tests drive it directly.

import type { Config, Machine, Reclaim } from '../types'

export const DEFAULTS: Config = {
  hosts: [],
  protect: ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Movies'],
  memAlertGB: 3,
  diskAlertPercent: 90,
  memCapGB: 8,
  scanRoots: ['~'],
  staleDays: 14,
  collectMinutes: 30,
  deepHours: 6,
  labels: {},
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d)
const strs = (v: unknown, d: string[]) =>
  Array.isArray(v) && v.every(x => typeof x === 'string') ? (v as string[]) : d

// Reads config.json text; anything missing or malformed falls back to DEFAULTS.
// `protect` adds to the defaults; `protectOnly` replaces them.
export function parseConfig(text: string | undefined): Config {
  let raw: Record<string, unknown> = {}
  try {
    const v: unknown = text ? JSON.parse(text) : {}
    if (v && typeof v === 'object' && !Array.isArray(v)) raw = v as Record<string, unknown>
  } catch {
    // a broken file: run on the defaults rather than not at all
  }
  const base = Array.isArray(raw.protectOnly) ? strs(raw.protectOnly, DEFAULTS.protect) : DEFAULTS.protect
  return {
    hosts: strs(raw.hosts, DEFAULTS.hosts).filter(h => /^[A-Za-z0-9_.@-]+$/.test(h)),
    protect: [...new Set([...base, ...strs(raw.protect, [])])],
    memAlertGB: num(raw.memAlertGB, DEFAULTS.memAlertGB),
    diskAlertPercent: num(raw.diskAlertPercent, DEFAULTS.diskAlertPercent),
    memCapGB: num(raw.memCapGB, DEFAULTS.memCapGB),
    scanRoots: strs(raw.scanRoots, DEFAULTS.scanRoots),
    staleDays: Math.max(1, num(raw.staleDays, DEFAULTS.staleDays)),
    collectMinutes: Math.max(5, num(raw.collectMinutes, DEFAULTS.collectMinutes)),
    deepHours: Math.max(1, num(raw.deepHours, DEFAULTS.deepHours)),
    labels: labelsOf(raw.labels),
  }
}

function labelsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, l] of Object.entries(v as Record<string, unknown>)) if (typeof l === 'string' && l.trim()) out[k] = l.trim()
  }
  return out
}

// The name a machine is shown under.
export const labelOf = (host: string, cfg: Config) => cfg.labels[host] ?? host

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// --- Bash command checks -------------------------------------------------

// rm/unlink/rmdir/shred, find -delete, find -exec rm, gio remove.
const DELETE =
  /(^|[\s;&|(`])(sudo\s+)?(command\s+)?(rm|unlink|rmdir|shred)(\s|$)|\s-delete(\s|$)|-exec\s+rm\b|\bgio\s+remove\b/

export function isDelete(command: string): boolean {
  return DELETE.test(command)
}

// Whether a command names, or runs inside, one of the protected folders.
// A protected entry is a folder name under home ("Downloads") or an absolute path.
export function touchesProtected(command: string, cwd: string, home: string, protect: readonly string[]): boolean {
  const homeRe = `(~|\\$HOME|\\$\\{HOME\\}|${escapeRe(home)})["']?/`
  for (const p of protect) {
    const abs = p.startsWith('/') ? p : `${home}/${p}`
    const spelled = p.startsWith('/') ? escapeRe(p) : `${homeRe}${escapeRe(p)}`
    if (new RegExp(`${spelled}(/|\\s|$|["'*])`).test(command)) return true
    if (cwd === abs || cwd.startsWith(`${abs}/`)) return true
  }
  return false
}

// `git config core.worktree <dir>` makes a repository's working folder some
// other directory, and when that directory goes away every git command in the
// repository fails. `git -c core.worktree=…` (one command only) is left alone.
export function setsCoreWorktree(command: string): boolean {
  return /\bgit\b[^;&|]*\bconfig\b[^;&|]*\bcore\.worktree\b/.test(command) && !/--(get|unset)/.test(command)
}

// Builds and test runs that can eat many GB.
const HEAVY =
  /(^|[\s;&|(])(\.\/gradlew|gradlew|gradle|\.\/mvnw|mvn|sbt|bazel|java\s+-jar|flutter\s+(test|build|drive)|cargo\s+(build|test|run|bench|nextest)|(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build)|go\s+(test|build)|make|ninja)(\s|$)/

export function isHeavy(command: string): boolean {
  return HEAVY.test(command) && !/\b(tidy-run|systemd-run)\b/.test(command)
}

// Runs the whole command under tidy-run, quoted for bash -c.
export function wrapHeavy(command: string, tidyRun: string, capGB: number): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return `${q(tidyRun)} -m ${capGB}G -- bash -c ${q(command)}`
}

// --- reports ---------------------------------------------------------------

type RawReport = {
  host?: unknown
  os?: unknown
  at?: unknown
  disk?: { total?: unknown; used?: unknown }
  disks?: { mount?: unknown; total?: unknown; used?: unknown }[]
  mem?: { total?: unknown; avail?: unknown }
  swap?: { total?: unknown; free?: unknown }
  top?: { name?: unknown; mb?: unknown }[]
  oomTracked?: unknown
  oom24h?: unknown
  lastKill?: unknown
  reclaim?: unknown
  error?: unknown
  errorAt?: unknown
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const s = (v: unknown) => (typeof v === 'string' ? v : '')

export function parseReclaim(v: unknown): Reclaim | undefined {
  if (!v || typeof v !== 'object') return undefined
  const r = v as Record<string, unknown>
  const biggest = Array.isArray(r.biggest)
    ? (r.biggest as { path?: unknown; gb?: unknown }[]).map(b => ({ path: s(b.path), gb: n(b.gb) }))
    : []
  return {
    days: n(r.days),
    buildGB: n(r.buildGB),
    buildDirs: n(r.buildDirs),
    worktreesGB: n(r.worktreesGB),
    worktrees: n(r.worktrees),
    biggest,
    at: n(r.at),
  }
}

// One report line from tidy-report (or a saved file) as a Machine; undefined
// when it is not a report.
export function parseReport(text: string): Machine | undefined {
  let d: RawReport
  try {
    d = JSON.parse(text) as RawReport
  } catch {
    return undefined
  }
  if (!d || typeof d !== 'object' || typeof d.host !== 'string') return undefined
  let mount = '/'
  let best = -1
  for (const x of d.disks ?? []) {
    const p = n(x.total) > 0 ? n(x.used) / n(x.total) : 0
    if (p >= best) {
      best = p
      mount = s(x.mount) || '/'
    }
  }
  return {
    host: d.host,
    os: s(d.os),
    at: n(d.at) * 1000,
    diskMount: mount,
    diskUsed: n(d.disk?.used),
    diskTotal: n(d.disk?.total),
    memAvail: n(d.mem?.avail),
    memTotal: n(d.mem?.total),
    swapUsed: n(d.swap?.total) - n(d.swap?.free),
    swapTotal: n(d.swap?.total),
    top: (d.top ?? []).map(t => ({ name: s(t.name), mb: n(t.mb) })),
    oomTracked: d.oomTracked === true,
    oom24h: n(d.oom24h),
    lastKill: s(d.lastKill),
    reclaim: parseReclaim(d.reclaim),
    error: s(d.error),
    errorAt: n(d.errorAt),
  }
}

// A quick report keeps the last deep scan's findings until the next one.
export function carryReclaim(fresh: Machine, previous: Machine | undefined): Machine {
  return fresh.reclaim || !previous?.reclaim ? fresh : { ...fresh, reclaim: previous.reclaim }
}

// What to save for a machine: the report as JSON, with the scan time on reclaim.
export function toSaved(m: Machine): string {
  return JSON.stringify(m)
}

export function fromSaved(text: string): Machine | undefined {
  try {
    const m = JSON.parse(text) as Machine
    return m && typeof m.host === 'string' && typeof m.at === 'number' ? m : undefined
  } catch {
    return undefined
  }
}

// --- alerts ----------------------------------------------------------------

export type AlertMemory = { lowAt: Map<string, number>; fullAt: Map<string, number>; oomSeen: Map<string, number> }

export const newAlertMemory = (): AlertMemory => ({ lowAt: new Map(), fullAt: new Map(), oomSeen: new Map() })

const ALERT_EVERY_MS = 10 * 60_000

// Toast lines for a set of machines: low memory and a full disk at most once
// per 10 minutes each, and every new out-of-memory kill.
export function alertsFor(machines: readonly Machine[], cfg: Config, now: number, mem: AlertMemory): string[] {
  const out: string[] = []
  for (const m of machines) {
    const name = labelOf(m.host, cfg)
    if (m.error || now - m.at > 2 * cfg.collectMinutes * 60_000) continue
    if (m.memTotal > 0 && m.memAvail < cfg.memAlertGB * 1024 ** 3 && now - (mem.lowAt.get(m.host) ?? 0) > ALERT_EVERY_MS) {
      mem.lowAt.set(m.host, now)
      const top = m.top[0]
      out.push(
        `${name}: memory low, ${(m.memAvail / 1024 ** 3).toFixed(1)} GB available` +
          (top ? ` (biggest: ${top.name} ${(top.mb / 1024).toFixed(1)} GB)` : ''),
      )
    }
    const pct = m.diskTotal > 0 ? (m.diskUsed / m.diskTotal) * 100 : 0
    if (pct >= cfg.diskAlertPercent && now - (mem.fullAt.get(m.host) ?? 0) > 6 * 60 * 60_000) {
      mem.fullAt.set(m.host, now)
      out.push(`${name}: disk ${m.diskMount} is ${Math.round(pct)}% full`)
    }
    const seen = mem.oomSeen.get(m.host)
    if (seen !== undefined && m.oom24h > seen) {
      out.push(`${name}: a process was killed for lack of memory${m.lastKill ? ` (${m.lastKill})` : ''}`)
    }
    mem.oomSeen.set(m.host, m.oom24h)
  }
  return out
}

// --- the cleanup request ----------------------------------------------------

export function cleanupText(host: string, self: string): string {
  const where = host === self ? 'this machine' : `${host} (over SSH)`
  return `Clean up ${where} using the tidy skill: measure it, show me the dry-run list, and delete only what I pick.`
}
