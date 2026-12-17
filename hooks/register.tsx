import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Config, Machine, Machines, Trashed } from '../types'
import {
  alertsFor,
  capGB,
  carryReclaim,
  cleanupText,
  DEFAULTS,
  fromSaved,
  isHeavy,
  isPersonal,
  labelOf,
  newAlertMemory,
  parseConfig,
  parseReport,
  planRemoval,
  setsCoreWorktree,
  toSaved,
  wrapHeavy,
} from './shared'

const PANE = 'tidy'
// Change the tag when Machine's fields change: it declines what an older
// version stored, which outlives a reload.
const machines = atom({ plugin: 'tidy', key: 'machines' } as const, { list: [], self: '', isBusy: false, isScanning: false, trashed: [] } as Machines, {
  shape: 'machines-2',
})

// Module state: starts over on each reload.
let home = ''
let cfg: Config = DEFAULTS
let hasSystemd = false
let memTotalKB = 0
const alertMemory = newAlertMemory()

const stateDir = () => `${home}/.local/state/tidy`
const configPath = () => `${home}/.config/tidy/config.json`

async function sh($: EngineInterface, script: string, timeoutMs = 30_000, stdin?: string) {
  return $.process.run(['sh', '-c', script], { timeoutMs, ...(stdin === undefined ? {} : { stdin }) })
}

async function loadConfig($: EngineInterface) {
  let text: string | undefined
  try {
    text = await $.fs.read(configPath())
  } catch {
    text = undefined
  }
  cfg = parseConfig(text)
}

const tidyTrash = ($: EngineInterface) => `${$.plugin.root}/bin/tidy-trash`

// What tidy moved to the trash and is still there, newest first.
async function refreshTrash($: EngineInterface) {
  const r = await $.process.run([tidyTrash($), '--list'])
  const trashed: Trashed[] = []
  for (const line of r.stdout.split('\n')) {
    try {
      const t = JSON.parse(line) as { id?: unknown; at?: unknown; path?: unknown; kb?: unknown }
      if (typeof t.id === 'string' && typeof t.path === 'string') {
        trashed.push({ id: t.id, at: Number(t.at) * 1000, path: t.path, kb: Number(t.kb) || 0 })
      }
    } catch {
      // not a list line
    }
  }
  await update($, machines, v => ({ ...v, trashed }))
}

// Opens a trashed file in the default viewer without taking it out of the trash.
async function preview($: EngineInterface, id: string) {
  const r = await $.process.run([tidyTrash($), '--open', id])
  if (r.exitCode !== 0) $.ui.toast(r.stderr.trim() || 'Could not open it.', { timeoutMs: 6000 })
}

async function restore($: EngineInterface, id: string) {
  const r = await $.process.run([tidyTrash($), '--restore', id])
  $.ui.toast(r.exitCode === 0 ? r.stdout.trim().replace(home, '~') : r.stderr.trim().replace(home, '~'), { timeoutMs: 8000 })
  await refreshTrash($)
}

async function readSaved($: EngineInterface): Promise<Machine[]> {
  const r = await sh($, `for f in "${stateDir()}"/reports/*.json; do [ -f "$f" ] && { cat "$f"; echo; }; done`)
  const list: Machine[] = []
  for (const line of r.stdout.split('\n')) {
    const m = line.trim() ? fromSaved(line) : undefined
    if (m) list.push(m)
  }
  return list
}

async function save($: EngineInterface, m: Machine) {
  const name = m.host.replace(/[^A-Za-z0-9_.-]/g, '_')
  await $.fs.write(`${stateDir()}/reports/${name}.json`, toSaved(m))
}

// Shows what is on disk: this session's collections and other sessions'.
async function refreshView($: EngineInterface) {
  const self = (await read($, machines)).self
  const saved = await readSaved($)
  const wanted = new Set([self, ...cfg.hosts])
  const list = saved
    .filter(m => wanted.has(m.host) || m.host === self)
    .sort((a, b) => (a.host === self ? -1 : b.host === self ? 1 : a.host.localeCompare(b.host)))
  await update($, machines, v => ({ ...v, list }))
  for (const text of alertsFor(list, cfg, Date.now(), alertMemory)) $.ui.toast(text, { timeoutMs: 20_000 })
}

// Runs tidy-report on one machine: here directly, elsewhere over SSH with the
// script on stdin, so nothing has to be installed there.
async function reportFrom($: EngineInterface, host: string, args: string[], timeoutMs: number) {
  const self = (await read($, machines)).self
  const script = `${$.plugin.root}/bin/tidy-report`
  const quoted = args.map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ')
  const r =
    host === self
      ? await sh($, `"${script}" ${quoted}`, timeoutMs)
      : await sh(
          $,
          `ssh -o BatchMode=yes -o ConnectTimeout=10 '${host}' "bash -s -- ${quoted.replace(/"/g, '\\"')}"`,
          timeoutMs,
          await $.fs.read(script),
        )
  return { report: parseReport(r.stdout.trim().split('\n').pop() ?? ''), error: (r.stderr || r.stdout).trim().split('\n').pop() ?? '' }
}

async function collectOne($: EngineInterface, host: string, isDeep: boolean, previous: Machine | undefined) {
  const args = isDeep ? ['--deep', String(cfg.staleDays), ...cfg.scanRoots] : []
  try {
    const { report, error } = await reportFrom($, host, args, isDeep ? 600_000 : 60_000)
    if (report) {
      const m = isDeep && report.reclaim ? { ...report, reclaim: { ...report.reclaim, at: Date.now() } } : report
      await save($, carryReclaim(m, previous))
      return
    }
    await save($, { ...(previous ?? emptyMachine(host)), error: error || 'no report', errorAt: Date.now() })
  } catch (err) {
    await save($, { ...(previous ?? emptyMachine(host)), error: String(err).slice(0, 200), errorAt: Date.now() })
  }
}

function emptyMachine(host: string): Machine {
  return {
    host, os: '', at: 0, diskMount: '/', diskUsed: 0, diskTotal: 0, memAvail: 0, memTotal: 0, swapUsed: 0,
    swapTotal: 0, top: [], oomTracked: false, oom24h: 0, lastKill: '', reclaim: undefined, error: '', errorAt: 0,
  }
}

// A stamp file shared by every session, so several sessions don't all ask.
async function claim($: EngineInterface, name: string, everyMs: number, force: boolean): Promise<boolean> {
  const path = `${stateDir()}/${name}.stamp`
  let last = 0
  try {
    last = Number((await $.fs.read(path)).trim()) || 0
  } catch {
    last = 0
  }
  if (!force && Date.now() - last < everyMs) return false
  await $.fs.write(path, String(Date.now()))
  return true
}

async function collect($: EngineInterface, force = false) {
  const state = await read($, machines)
  if (state.isBusy) return
  await loadConfig($)
  const saved = new Map((await readSaved($)).map(m => [m.host, m]))
  // This machine every minute; the others every collectMinutes.
  await collectOne($, state.self, false, saved.get(state.self))
  if (await claim($, 'collect', cfg.collectMinutes * 60_000, force)) {
    await update($, machines, v => ({ ...v, isBusy: true }))
    try {
      await Promise.all(cfg.hosts.filter(h => h !== state.self).map(h => collectOne($, h, false, saved.get(h))))
    } finally {
      await update($, machines, v => ({ ...v, isBusy: false }))
    }
  }
  await refreshView($)
  if (await claim($, 'purge', 24 * 60 * 60_000, false)) {
    await $.process.run([tidyTrash($), '--purge', String(cfg.trashDays)], { timeoutMs: 120_000 })
  }
  await refreshTrash($)
  if (await claim($, 'deep', cfg.deepHours * 60 * 60_000, false)) void deepScan($)
}

async function deepScan($: EngineInterface) {
  const state = await read($, machines)
  if (state.isScanning) return
  await update($, machines, v => ({ ...v, isScanning: true }))
  try {
    const saved = new Map((await readSaved($)).map(m => [m.host, m]))
    const hosts = [state.self, ...cfg.hosts.filter(h => h !== state.self)]
    await Promise.all(hosts.map(h => collectOne($, h, true, saved.get(h))))
  } finally {
    await update($, machines, v => ({ ...v, isScanning: false }))
    await refreshView($)
  }
}

async function startCleanup($: EngineInterface, host: string) {
  const self = (await read($, machines)).self
  await $.prompt.submit({ text: cleanupText(host, self) })
}

const GB = 1024 ** 3
const gb = (bytes: number) => (bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1)
const pct = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.max(0, Math.round((part / whole) * 100))) : 0)
const ago = (at: number) => {
  if (!at) return 'never'
  const s = Math.round((Date.now() - at) / 1000)
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    home = (await sh($, 'printf %s "$HOME"')).stdout
    const self = (await sh($, 'uname -n | cut -d. -f1')).stdout.trim()
    await sh($, `mkdir -p "${stateDir()}/reports"`)
    await update($, machines, v => ({ ...v, self, isBusy: false, isScanning: false }))
    await loadConfig($)
    hasSystemd = (await sh($, 'command -v systemd-run >/dev/null && systemctl --user show-environment >/dev/null 2>&1 && echo yes')).stdout.trim() === 'yes'
    memTotalKB = Number((await sh($, "awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null")).stdout.trim()) || 0

    // A command another plugin already owns is refused: the rest still starts.
    const register = (spec: Parameters<typeof $.command.register>[0]) =>
      $.command.register(spec).catch((err: unknown) => $.ui.toast(`${$.plugin.name}: ${String(err).slice(0, 160)}`))
    await register({ name: 'tidy-pane', description: 'Show every machine\'s disk, memory and what can be freed' })
    await register({
      name: 'tidy',
      description: 'Clean up a machine with the tidy:cleanup skill (dry-run list first)',
      argumentHint: '[machine]',
    })
    void collect($)
    $.clock.every(60_000, () => void collect($))
    void $.ui.open({ id: PANE, title: 'Tidy' })
    return next(e)
  })

  // Tell the model where the plugin's scripts and config are.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    const text =
      `The tidy plugin is installed. Its scripts are in ${$.plugin.root}/bin: tidy-report (read-only JSON report; ` +
      '`--deep DAYS ROOT...` adds reclaimable build output and finished worktrees; runs on another machine with ' +
      '`ssh HOST bash -s -- ARGS < tidy-report`), tidy-run (`tidy-run -m 8G -- CMD` runs CMD under a memory cap) and ' +
      'tidy-trash (`tidy-trash PATH...` moves the owner\'s files to the trash so they can be restored; `--list`, `--restore ID`). ' +
      'Remove the owner\'s own files (protected folders, photos, videos) with tidy-trash, never rm. ' +
      `Saved reports are in ${stateDir()}/reports, the config in ${configPath()}.`
    return { sections: [...r.sections, { id: 'tidy-plugin', text, scope: 'session' as const }] }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const cwd = await $.session.cwd()
    const removal = planRemoval(e.command, cwd, home, cfg, tidyTrash($))
    if (removal.kind === 'deny') return { deny: `${$.plugin.name}: ${removal.reason}` }
    if (removal.kind === 'trash') {
      const ran = await next({ ...e, command: removal.command })
      void refreshTrash($)
      return ran
    }
    if (setsCoreWorktree(e.command)) {
      return {
        deny:
          `${$.plugin.name}: \`git config core.worktree\` points the repository at another folder; when that folder ` +
          'goes away, every git command in the repository fails. Use `git worktree add <dir>` or `git archive` instead.',
      }
    }
    const cap = capGB(cfg, memTotalKB)
    if (hasSystemd && cap > 0 && isHeavy(e.command)) {
      return next({ ...e, command: wrapHeavy(e.command, `${$.plugin.root}/bin/tidy-run`, cap) })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Writing over an existing photo or a file in a protected folder destroys it.
  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    // Protected folders only: generated images in projects get rewritten all the time.
    if (isPersonal(e.file_path, home, { ...cfg, protectMedia: false })) {
      const exists = await $.fs.stat(e.file_path).then(
        () => true,
        () => false,
      )
      if (exists) {
        return {
          deny:
            `${$.plugin.name}: ${e.file_path.replace(home, '~')} is one of your own files; writing over it would lose it. ` +
            'Write to a new name, or move the old one to the trash first with tidy-trash.',
        }
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'tidy-pane' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Tidy' })
    void collect($, true)
    return { text: 'Tidy pane opened.' }
  })

  on('command.run', { command: 'tidy' }, async ($, e) => {
    const state = await read($, machines)
    const asked = e.args.trim()
    const host = asked === '' || asked === 'local' ? state.self : asked
    const byLabel = Object.entries(cfg.labels).find(([, l]) => l === asked)?.[0]
    const known = [state.self, ...cfg.hosts]
    const target = byLabel && known.includes(byLabel) ? byLabel : host
    if (!known.includes(target)) {
      return { text: `"${host}" is not one of your machines: ${known.join(', ')}. Add it to "hosts" in ${configPath().replace(home, '~')}.` }
    }
    const text = cleanupText(target, state.self)
    // A command's own hook may not submit (it holds the turn): send it just after.
    $.clock.after(0, () => void $.prompt.submit({ text }))
    return { text: `Starting cleanup of ${labelOf(target, cfg)}.` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const v = await read($, machines)
    const term = e.surface === 'terminal'
    const track = term ? 'userMessageBackground' : 'promptBorder'
    const barH = term ? 1 : 0.3
    const level = (p: number) => (p >= 90 ? 'error' : p >= 75 ? 'warning' : 'success')
    const bar = (label: string, p: number, note: string) => (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text>{label}</Text>
          <Text dimColor>{note}</Text>
        </Box>
        <Box width="100%" height={barH} backgroundColor={track}>
          <Box width={`${p}%`} height={barH} backgroundColor={level(p)} />
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box justifyContent="space-between">
          <Text bold>Machines</Text>
          <Box gap={1}>
            <Button key="collect" onPress={() => void collect($, true)}>{v.isBusy ? 'Collecting…' : 'Collect now'}</Button>
            <Button key="scan" onPress={() => void deepScan($)}>{v.isScanning ? 'Scanning…' : 'Scan'}</Button>
          </Box>
        </Box>
        {v.list.length === 0 && <Text dimColor>No reports yet.</Text>}
        {v.list.map(m => {
          const dp = pct(m.diskUsed, m.diskTotal)
          const mp = pct(m.memTotal - m.memAvail, m.memTotal)
          const r = m.reclaim
          return (
            <Box flexDirection="column">
              <Box justifyContent="space-between">
                <Text bold>
                  {labelOf(m.host, cfg)}
                  {m.host === v.self ? <Text dimColor> (this machine)</Text> : ''}
                </Text>
                <Box gap={1}>
                  <Text dimColor>{ago(m.at)}</Text>
                  <Button key={`clean-${m.host}`} onPress={() => void startCleanup($, m.host)}>Clean up</Button>
                </Box>
              </Box>
              {bar(m.diskMount === '/' ? 'disk' : `disk ${m.diskMount}`, dp, `${dp}% · ${gb(m.diskTotal - m.diskUsed)} GB free`)}
              {bar('memory', mp, `${gb(m.memAvail)} GB available`)}
              {m.oom24h > 0 && (
                <Text color="error">
                  {m.oom24h} killed for lack of memory in 24 h{m.lastKill ? ` · last: ${m.lastKill}` : ''}
                </Text>
              )}
              {r && (r.buildGB >= 0.1 || r.worktrees > 0) ? (
                <Text color="warning">
                  Can free {r.buildGB.toFixed(1)} GB of old build output ({r.buildDirs} folders)
                  {r.worktrees > 0 ? `, ${r.worktrees} finished worktrees (${r.worktreesGB.toFixed(1)} GB)` : ''}
                </Text>
              ) : r ? (
                <Text dimColor>Nothing old to free · scanned {ago(r.at)}</Text>
              ) : null}
              {m.top.length > 0 && (
                <Text dimColor>top: {m.top.slice(0, 3).map(t => `${t.name} ${t.mb >= 1024 ? `${(t.mb / 1024).toFixed(1)} GB` : `${t.mb} MB`}`).join(' · ')}</Text>
              )}
              {m.error !== '' && <Text color="warning">unreachable {ago(m.errorAt)}: {m.error}</Text>}
            </Box>
          )
        })}
        <Box flexDirection="column">
          <Text bold>Recently removed</Text>
          {v.trashed.length === 0 ? (
            <Text dimColor>Nothing. Your own files go to the trash, never straight to deletion.</Text>
          ) : (
            v.trashed.slice(0, 6).map(t => (
              <Box flexDirection="column">
                <Box justifyContent="space-between" gap={1}>
                  <Box flexShrink={1}>
                    <Text wrap="truncate-middle">{t.path.split('/').pop()}</Text>
                  </Box>
                  <Box gap={1} flexShrink={0}>
                    <Button key={`preview-${t.id}`} onPress={() => void preview($, t.id)}>Preview</Button>
                    <Button key={`restore-${t.id}`} onPress={() => void restore($, t.id)}>Restore</Button>
                  </Box>
                </Box>
                <Text dimColor wrap="truncate-middle">
                  {ago(t.at)} · {t.kb >= 1024 ? `${(t.kb / 1024).toFixed(1)} MB` : `${t.kb} KB`} · from{' '}
                  {t.path.replace(home, '~').split('/').slice(0, -1).join('/') || '/'}
                </Text>
              </Box>
            ))
          )}
          {v.trashed.length > 0 && <Text dimColor>Emptied for good after {cfg.trashDays} days.</Text>}
        </Box>
        <Text dimColor>Machines and limits: {configPath().replace(home, '~')}</Text>
      </Box>
    )
  })
}
