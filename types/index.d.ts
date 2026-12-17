// The tidy plugin's own types and the state it keeps (its contract).

export type Config = {
  /** Other machines to report on, as SSH host names. This machine is always included. */
  hosts: string[]
  /** Folders under home (or absolute paths) where Claude must trash files, never delete them. */
  protect: string[]
  /** Alert when a machine has less memory available than this. */
  memAlertGB: number
  /** Alert when a machine's fullest disk reaches this percentage. */
  diskAlertPercent: number
  /** Memory cap for builds and test runs Claude starts (Linux with systemd); 0 turns it off, -1 (the default) is half the machine's memory. */
  memCapGB: number
  /** Where the deep scan looks for build output and finished worktrees. */
  scanRoots: string[]
  /** Build output and worktrees untouched this many days count as reclaimable. */
  staleDays: number
  /** How often other machines are asked for a report. */
  collectMinutes: number
  /** How often the deep scan runs. */
  deepHours: number
  /** Display names for machines, by host name: { "android-7f3a": "tablet" }. */
  labels: Record<string, string>
  /** Treat photos and videos as your own files wherever they are. */
  protectMedia: boolean
  /** Days before what tidy moved to the trash is emptied for good. */
  trashDays: number
}

export type Trashed = { id: string; at: number; path: string; kb: number }

export type Proc = { name: string; mb: number }

export type Reclaim = {
  days: number
  buildGB: number
  buildDirs: number
  worktreesGB: number
  worktrees: number
  biggest: { path: string; gb: number }[]
  at: number
}

export type Machine = {
  host: string
  os: string
  at: number
  diskMount: string
  diskUsed: number
  diskTotal: number
  memAvail: number
  memTotal: number
  swapUsed: number
  swapTotal: number
  top: Proc[]
  oomTracked: boolean
  oom24h: number
  lastKill: string
  reclaim: Reclaim | undefined
  error: string
  errorAt: number
}

export type Machines = { list: Machine[]; self: string; isBusy: boolean; isScanning: boolean; trashed: Trashed[] }

declare module 'claude-code' {
  interface PluginState {
    tidy: { machines: Shaped<Machines> }
  }
}
