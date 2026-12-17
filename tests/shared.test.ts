import { expect, test } from 'claude-code/testing'

import {
  alertsFor,
  carryReclaim,
  cleanupText,
  DEFAULTS,
  isDelete,
  isHeavy,
  newAlertMemory,
  parseConfig,
  parseReport,
  setsCoreWorktree,
  touchesProtected,
  wrapHeavy,
} from '../hooks/shared'

const HOME = '/home/me'
const P = DEFAULTS.protect

const blocked = (command: string, cwd = HOME, protect = P) => isDelete(command) && touchesProtected(command, cwd, HOME, protect)

test('the delete guard blocks deletes in protected folders', async () => {
  expect(blocked('rm -rf ~/Downloads/old.zip')).toBe(true)
  expect(blocked('cd ~/Desktop && rm *.mp4')).toBe(true)
  expect(blocked('rm "$HOME/Videos/a.mp4"')).toBe(true)
  expect(blocked('find /home/me/Pictures -name x -delete')).toBe(true)
  expect(blocked('rm -f a.pdf', '/home/me/Documents/taxes')).toBe(true)
  expect(blocked('rm ~/Archive/x', HOME, [...P, 'Archive'])).toBe(true)
  expect(blocked('rm /srv/media/x', HOME, [...P, '/srv/media'])).toBe(true)
})

test('the delete guard lets everything else through', async () => {
  expect(blocked('gio trash ~/Downloads/old.zip')).toBe(false)
  expect(blocked('trash ~/Downloads/old.zip')).toBe(false)
  expect(blocked('rm -rf ~/projects/app/build')).toBe(false)
  expect(blocked('ls ~/Downloads')).toBe(false)
  expect(blocked('rm ~/Downloads-notes.txt')).toBe(false)
  expect(blocked('rm -rf node_modules', '/home/me/code/app')).toBe(false)
})

test('core.worktree: setting it is refused, reading or a one-off -c is not', async () => {
  expect(setsCoreWorktree('git config core.worktree /tmp/x')).toBe(true)
  expect(setsCoreWorktree('git -C repo config --local core.worktree /tmp/x')).toBe(true)
  expect(setsCoreWorktree('git config --get core.worktree')).toBe(false)
  expect(setsCoreWorktree('git config --unset core.worktree')).toBe(false)
  expect(setsCoreWorktree('git -c core.worktree=/tmp/x status')).toBe(false)
})

test('heavy builds get a memory cap, quoted safely', async () => {
  expect(isHeavy('./gradlew test')).toBe(true)
  expect(isHeavy('cd app && flutter test --no-pub')).toBe(true)
  expect(isHeavy('cargo build --release')).toBe(true)
  expect(isHeavy('npm run build')).toBe(true)
  expect(isHeavy('git status')).toBe(false)
  expect(isHeavy('cargo --version')).toBe(false)
  expect(isHeavy('tidy-run -m 4G -- ./gradlew test')).toBe(false)
  expect(wrapHeavy("echo 'hi' && make", '/p/bin/tidy-run', 8)).toBe(
    `'/p/bin/tidy-run' -m 8G -- bash -c 'echo '\\''hi'\\'' && make'`,
  )
})

test('config: defaults, additions and bad input', async () => {
  expect(parseConfig(undefined)).toEqual(DEFAULTS)
  expect(parseConfig('not json')).toEqual(DEFAULTS)
  const c = parseConfig(JSON.stringify({ hosts: ['devbox', 'bad host;rm'], protect: ['Archive'], memCapGB: 0, staleDays: 0 }))
  expect(c.hosts).toEqual(['devbox'])
  expect(c.protect).toContain('Archive')
  expect(c.protect).toContain('Downloads')
  expect(c.memCapGB).toBe(0)
  expect(c.staleDays).toBe(1)
  expect(parseConfig(JSON.stringify({ protectOnly: ['Work'] })).protect).toEqual(['Work'])
})

const REPORT = {
  host: 'box', os: 'Linux', at: 1_800_000_000,
  disk: { total: 100 * 2 ** 30, used: 95 * 2 ** 30 },
  disks: [{ mount: '/', total: 50 * 2 ** 30, used: 10 * 2 ** 30 }, { mount: '/home', total: 100 * 2 ** 30, used: 95 * 2 ** 30 }],
  mem: { total: 16 * 2 ** 30, avail: 2 * 2 ** 30 }, swap: { total: 8 * 2 ** 30, free: 2 * 2 ** 30 },
  top: [{ name: 'java', mb: 6144 }], oomTracked: true, oom24h: 0, lastKill: '', tools: ['git'],
}

test('a report parses, and its fullest disk is the one shown', async () => {
  const m = parseReport(JSON.stringify(REPORT))
  expect(m?.host).toBe('box')
  expect(m?.diskMount).toBe('/home')
  expect(m?.swapUsed).toBe(6 * 2 ** 30)
  expect(m?.top[0]?.name).toBe('java')
  expect(parseReport('garbage')).toBeUndefined()
  expect(parseReport('{"no":"host"}')).toBeUndefined()
})

test('a quick report keeps the last deep scan', async () => {
  const deep = parseReport(JSON.stringify({ ...REPORT, reclaim: { days: 14, buildGB: 12, buildDirs: 3, worktreesGB: 1, worktrees: 2, biggest: [] } }))!
  const quick = parseReport(JSON.stringify(REPORT))!
  expect(carryReclaim(quick, deep).reclaim?.buildGB).toBe(12)
  expect(carryReclaim(deep, quick).reclaim?.buildGB).toBe(12)
})

test('alerts: low memory and a full disk once, every new OOM kill', async () => {
  const mem = newAlertMemory()
  const now = 1_800_000_000_000 + 60_000
  const m = parseReport(JSON.stringify(REPORT))!
  expect(alertsFor([m], DEFAULTS, now, mem)).toEqual([
    'box: memory low, 2.0 GB available (biggest: java 6.0 GB)',
    'box: disk /home is 95% full',
  ])
  expect(alertsFor([m], DEFAULTS, now + 60_000, mem)).toEqual([])
  const killed = { ...m, oom24h: 1, lastKill: 'java 5.9 GB' }
  expect(alertsFor([killed], DEFAULTS, now + 120_000, mem)).toEqual(['box: a process was killed for lack of memory (java 5.9 GB)'])
  const stale = { ...m, at: now - 3 * 60 * 60_000 }
  expect(alertsFor([stale], DEFAULTS, now + 20 * 60_000, newAlertMemory())).toEqual([])
})

test('the cleanup request names the machine', async () => {
  expect(cleanupText('box', 'box')).toContain('Clean up this machine')
  expect(cleanupText('devbox', 'box')).toContain('Clean up devbox (over SSH)')
})

test('labels: display names for machines, used in alerts', async () => {
  const c = parseConfig(JSON.stringify({ labels: { 'android-7f3a': 'tablet', bad: 3, empty: ' ' } }))
  expect(c.labels).toEqual({ 'android-7f3a': 'tablet' })
  const m = parseReport(JSON.stringify({ ...REPORT, host: 'android-7f3a' }))!
  expect(alertsFor([m], c, 1_800_000_000_000 + 60_000, newAlertMemory())[0]).toContain('tablet: memory low')
})
