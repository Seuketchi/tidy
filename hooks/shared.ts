// Pure logic for the tidy plugin: config, command checks, reports, alerts.
// Nothing here touches the engine, so the tests drive it directly.

import type { Config, Machine, Reclaim } from '../types'

export const DEFAULTS: Config = {
  hosts: [],
  protect: ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Movies'],
  memAlertGB: 3,
  diskAlertPercent: 90,
  // -1: half the machine's memory (see capGB). A fixed 8 GB killed Android
  // release builds on a 32 GB machine.
  memCapGB: -1,
  scanRoots: ['~'],
  staleDays: 14,
  collectMinutes: 30,
  deepHours: 6,
  labels: {},
  protectMedia: true,
  trashDays: 30,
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
    protectMedia: raw.protectMedia === false ? false : DEFAULTS.protectMedia,
    trashDays: Math.max(1, num(raw.trashDays, DEFAULTS.trashDays)),
  }
}

function labelsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, l] of Object.entries(v as Record<string, unknown>)) if (typeof l === 'string' && l.trim()) out[k] = l.trim()
  }
  return out
}

// The memory cap for builds, in GB: memCapGB when set (0 = off), else half the
// machine's memory and never under 4 GB. memTotalKB is /proc/meminfo's MemTotal.
export function capGB(cfg: Config, memTotalKB: number): number {
  if (cfg.memCapGB >= 0) return cfg.memCapGB
  return Math.max(4, Math.floor(memTotalKB / 1048576 / 2))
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

// --- your own files: removing them moves them to the trash ---------------

// Photos and videos are the owner's wherever they are.
const MEDIA = /\.(jpe?g|heic|heif|png|gif|webp|tiff?|bmp|raw|cr2|cr3|nef|arw|dng|orf|rw2|mp4|mov|m4v|avi|mkv|3gp|webm)$/i
const MEDIA_GLOB = /\*\.(jpe?g|heic|heif|png|gif|webp|tiff?|raw|dng|mp4|mov|m4v|mkv)\b/i

// Splits a simple command line into its words, keeping each word's raw
// spelling (quotes, globs) and its unquoted value; undefined when the line
// holds anything a word list cannot carry safely (;, &, |, <, >, `, $( ).
export function words(line: string): { raw: string; value: string }[] | undefined {
  const out: { raw: string; value: string }[] = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++
    if (i >= line.length) break
    let raw = ''
    let value = ''
    while (i < line.length && !/\s/.test(line[i]!)) {
      const c = line[i]!
      if (/[;&|<>`]/.test(c) || (c === '$' && line[i + 1] === '(')) return undefined
      if (c === "'") {
        const j = line.indexOf("'", i + 1)
        if (j < 0) return undefined
        raw += line.slice(i, j + 1)
        value += line.slice(i + 1, j)
        i = j + 1
      } else if (c === '"') {
        const j = line.indexOf('"', i + 1)
        if (j < 0) return undefined
        const inner = line.slice(i + 1, j)
        if (/`|\$\(/.test(inner)) return undefined
        raw += line.slice(i, j + 1)
        value += inner
        i = j + 1
      } else if (c === '\\' && i + 1 < line.length) {
        raw += line.slice(i, i + 2)
        value += line[i + 1]
        i += 2
      } else {
        raw += c
        value += c
        i++
      }
    }
    out.push({ raw, value })
  }
  return out
}

// A path as the shell would read it: ~ and $HOME expanded, relative to cwd.
function resolvePath(value: string, cwd: string, home: string): string {
  let p = value.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
  if (!p.startsWith('/')) p = `${cwd}/${p}`
  return p.replace(/\/+$/, '') || '/'
}

// Whether a path is the owner's own: inside a protected folder, or a photo or
// video anywhere (when protectMedia is on).
export function isPersonal(path: string, home: string, cfg: Config): boolean {
  for (const p of cfg.protect) {
    const abs = p.startsWith('/') ? p : `${home}/${p}`
    if (path === abs || path.startsWith(`${abs}/`)) return true
  }
  return cfg.protectMedia && (MEDIA.test(path) || MEDIA_GLOB.test(path))
}

// Text that is written out rather than run: the body of a heredoc fed to cat
// or tee or into a file, and commands that only print, search or record text
// (echo, printf, grep, a commit message…). What is left is what may act on
// files. A heredoc fed to a shell or an interpreter is kept: it runs.
const TEXT_ONLY = /^\s*(echo|printf|grep|rg|ugrep|cat|head|tail|less|jq|ls|git\s+(commit|tag|log|show|diff|grep|notes|status|add)|gh)\b/

export function codeView(command: string): string {
  const lines = command.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)
    const before = m ? line.slice(0, m.index) : ''
    const writesOut = m && (/(^|[;&|]\s*)(cat|tee)\b/.test(before) || />\s*\S*\s*$/.test(before) || />[^|]*$/.test(line.slice(m.index)))
    out.push(line)
    if (m && writesOut) {
      while (i + 1 < lines.length && lines[i + 1]!.trim() !== m[2]) i++
    }
  }
  return out
    .join('\n')
    .split(/\n|&&|\|\||;/)
    .filter(seg => !TEXT_ONLY.test(seg))
    .join('\n')
}

export type Removal = { kind: 'pass' } | { kind: 'trash'; command: string } | { kind: 'deny'; reason: string }

// Other ways a command can destroy files.
const DESTROYS =
  /os\.(remove|unlink)|shutil\.rmtree|\.unlink\(|unlinkSync|rmSync|\brimraf\b|\brsync\b[^|;&]*--delete|\bgit\s+clean\b|\btruncate\s+-s\s*0|\bmv\b[^|;&]*\s(\/tmp|\/dev\/null)(\/|\s|$)/

// Decides what happens to a command that may remove the owner's files:
// a plain `rm` of them becomes a move to the trash; anything else that would
// destroy them is refused; the rest passes.
export function planRemoval(command: string, cwd: string, home: string, cfg: Config, tidyTrash: string): Removal {
  const line = command.trim()
  const simple = /^(command\s+)?rm\s/.test(line) ? words(line) : undefined
  if (simple) {
    const args = simple.slice(simple[0]?.value === 'command' ? 2 : 1)
    let afterDashes = false
    const targets: string[] = []
    for (const w of args) {
      if (!afterDashes && w.value === '--') afterDashes = true
      else if (!afterDashes && w.value.startsWith('-')) continue
      else targets.push(w.value)
    }
    if (targets.some(t => isPersonal(resolvePath(t, cwd, home), home, cfg))) {
      const q = `'${tidyTrash.replace(/'/g, `'\\''`)}'`
      return { kind: 'trash', command: `${q} ${args.map(w => w.raw).join(' ')}` }
    }
    return { kind: 'pass' }
  }
  const code = codeView(command)
  if (/^\s*sudo\s+rm\s/.test(code) && /^\s*sudo\s+rm\s/.test(line)) {
    const w = words(line.replace(/^\s*sudo\s+/, ''))
    const hit = w?.slice(1).some(x => !x.value.startsWith('-') && isPersonal(resolvePath(x.value, cwd, home), home, cfg))
    if (hit || !w) {
      return { kind: 'deny', reason: 'removing your own files as root is refused; use tidy-trash without sudo.' }
    }
    return { kind: 'pass' }
  }
  if (!(isDelete(code) || DESTROYS.test(code))) return { kind: 'pass' }
  const mentionsMedia =
    cfg.protectMedia && (MEDIA_GLOB.test(code) || code.split(/[\s"'=(),]+/).some(t => MEDIA.test(t.replace(/[*]+$/, ''))))
  if (touchesProtected(code, cwd, home, cfg.protect) || mentionsMedia) {
    return {
      kind: 'deny',
      reason:
        `this would remove your own files (in ${cfg.protect.join(', ')}${cfg.protectMedia ? ', or photos and videos' : ''}) ` +
        `with no way back. Use \`tidy-trash <path>…\` (${tidyTrash}) instead: it moves them to the trash, where they can be restored.`,
    }
  }
  return { kind: 'pass' }
}

// `git config core.worktree <dir>` makes a repository's working folder some
// other directory, and when that directory goes away every git command in the
// repository fails. `git -c core.worktree=…` (one command only) is left alone,
// and so is text that only mentions it (a heredoc, a commit message): only a
// command segment that starts with git counts.
export function setsCoreWorktree(command: string): boolean {
  return codeView(command)
    .split(/\n|&&|\|\||;|\|/)
    .some(
      seg =>
        /^\s*(sudo\s+)?(\S+=\S+\s+)*git\s(?:[^#]*\s)?config\s(?:[^#]*\s)?core\.worktree\b/.test(seg) &&
        !/--(get|unset)\b/.test(seg),
    )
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
  return `Clean up ${where} using the tidy:cleanup skill: measure it, show me the dry-run list, and delete only what I pick.`
}
