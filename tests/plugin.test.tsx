import { expect, test } from 'claude-code/testing'

declare const setTimeout: (fn: (...a: unknown[]) => void, ms: number) => unknown

const SAVED = JSON.stringify({
  host: 'box', os: 'Linux', at: Date.now(), diskMount: '/home', diskUsed: 80 * 2 ** 30, diskTotal: 100 * 2 ** 30,
  memAvail: 8 * 2 ** 30, memTotal: 16 * 2 ** 30, swapUsed: 0, swapTotal: 0, top: [{ name: 'chrome', mb: 2048 }],
  oomTracked: true, oom24h: 2, lastKill: 'java 5.9 GB',
  reclaim: { days: 14, buildGB: 12.5, buildDirs: 7, worktreesGB: 1, worktrees: 3, biggest: [], at: Date.now() },
  error: '', errorAt: 0,
})

// Answers the plugin's shell calls the way a Linux box with systemd would.
function engine(
  on: any,
  sent: string[],
  config = '{"hosts":["far"],"protect":["Archive"]}',
  run?: (argv: string[]) => string | undefined,
) {
  on('process.run', (_: unknown, e: any) => {
    const own = run?.(e.argv as string[])
    if (own !== undefined) return { value: { exitCode: 0, stdout: own, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const script = String(e.argv?.[2] ?? '')
    const stdout = script.includes('printf %s "$HOME"')
      ? '/home/me'
      : script.includes('uname -n')
        ? 'box\n'
        : script.includes('show-environment')
          ? 'yes\n'
          : script.includes('/proc/meminfo')
            ? '32505856\n'
          : script.includes('/reports/*.json')
            ? SAVED + '\n'
            : ''
    return { value: { exitCode: 0, stdout, stderr: '' } }
  })
  on('fs.read', (_: unknown, e: any) => ({ value: String(e.path).endsWith('config.json') ? config : '' }))
  on('fs.write', () => ({ value: {} }))
  on('clock.every', () => ({ value: {} }))
  on('clock.after', () => ({ value: {} }))
  on('command.register', () => ({ value: { command: 'x' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/home/me' }))
  on('prompt.submit', (_: unknown, e: any) => {
    sent.push(e.text)
    return { drop: 'test' }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('tool.call', (_: unknown, e: any) => ({ result: { ran: e.command } }))
}

const start = async ($: any) => {
  await $.session.start({ cwd: '/home/me', surface: 'terminal', isInteractive: true })
  await new Promise<void>(r => setTimeout(() => r(), 100))
}

test('Bash calls: your own files go to the trash, other ways of destroying them and core.worktree are refused, builds get a cap', async ($, on) => {
  engine(on, [])
  await start($)
  const del: any = await $.tool.call({ tool: 'Bash', command: 'rm -rf ~/Archive/old' })
  expect(String(del.result?.ran)).toMatch(/bin\/tidy-trash' -rf ~\/Archive\/old$/)
  const gone: any = await $.tool.call({ tool: 'Bash', command: 'find ~/Pictures -name "*.jpg" -delete' })
  expect(String(gone.deny)).toContain('tidy-trash')
  const wt: any = await $.tool.call({ tool: 'Bash', command: 'git config core.worktree /tmp/scratch/x' })
  expect(String(wt.deny)).toContain('core.worktree')
  const build: any = await $.tool.call({ tool: 'Bash', command: './gradlew test' })
  // No memCapGB set: half of a 31 GB machine.
  expect(String(build.result?.ran)).toMatch(/bin\/tidy-run' -m 15G -- bash -c '\.\/gradlew test'$/)
  const plain: any = await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  expect(plain.result?.ran).toBe('ls -la')
})

test('a memCapGB set in the config wins over the default', async ($, on) => {
  engine(on, [], '{"memCapGB":12}')
  await start($)
  const build: any = await $.tool.call({ tool: 'Bash', command: './gradlew test' })
  expect(String(build.result?.ran)).toContain("-m 12G -- bash -c")
})

test('memCapGB 0 turns the cap off', async ($, on) => {
  engine(on, [], '{"memCapGB":0}')
  await start($)
  const build: any = await $.tool.call({ tool: 'Bash', command: './gradlew test' })
  expect(build.result?.ran).toBe('./gradlew test')
})

test('/tidy picks this machine by default, a known one by name, and refuses others', async ($, on) => {
  const sent: string[] = []
  engine(on, sent)
  await start($)
  const here: any = await $.command.run({ command: 'tidy', args: '' } as any)
  expect(here.text).toBe('Starting cleanup of box.')
  const far: any = await $.command.run({ command: 'tidy', args: 'far' } as any)
  expect(far.text).toBe('Starting cleanup of far.')
  const bad: any = await $.command.run({ command: 'tidy', args: 'nope' } as any)
  expect(bad.text).toContain('is not one of your machines')
  await new Promise<void>(r => setTimeout(() => r(), 50))
  expect(sent).toEqual([
    'Clean up this machine using the tidy:cleanup skill: measure it, show me the dry-run list, and delete only what I pick.',
    'Clean up far (over SSH) using the tidy:cleanup skill: measure it, show me the dry-run list, and delete only what I pick.',
  ])
})

test('the pane shows each machine with what can be freed, on every surface', async ($, on) => {
  const sent: string[] = []
  engine(on, sent)
  await start($)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({
      plugin: 'tidy', component: 'Pane', requestId: 'tidy', surface,
      props: { title: 'Tidy', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
    } as any)
    expect((await ui.find({ type: 'Text', text: /Can free 12\.5 GB/ }))?.text).toContain('3 finished worktrees')
    expect((await ui.find({ type: 'Text', text: /killed for lack of memory/ }))?.text).toContain('java 5.9 GB')
    expect((await ui.find({ type: 'Text', text: /^disk \/home$/ }))?.text).toBe('disk /home')
    if (surface === 'terminal') await ui.press({ key: 'clean-box' })
    await ui.unmount()
  }
  await new Promise<void>(r => setTimeout(() => r(), 50))
  expect(sent[0]).toContain('Clean up this machine')
})

test('labels show in the pane, and /tidy takes a label', async ($, on) => {
  const sent: string[] = []
  engine(on, sent, '{"hosts":["far"],"labels":{"box":"laptop","far":"devbox"}}')
  await start($)
  const ui = await $.ui.mount({
    plugin: 'tidy', component: 'Pane', requestId: 'tidy', surface: 'terminal',
    props: { title: 'Tidy', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
  } as any)
  expect(await ui.find({ type: 'Text', text: /^laptop/ })).toBeDefined()
  await ui.unmount()
  const r: any = await $.command.run({ command: 'tidy', args: 'devbox' } as any)
  expect(r.text).toBe('Starting cleanup of devbox.')
  await new Promise<void>(res => setTimeout(() => res(), 50))
  expect(sent[0]).toContain('Clean up far (over SSH)')
})

test('Recently removed lists what went to the trash; Preview opens it, Restore puts it back', async ($, on) => {
  const restored: string[] = []
  const opened: string[] = []
  const item = JSON.stringify({ id: '1797480000-IMG_0412.heic', at: Math.floor(Date.now() / 1000) - 120, path: '/home/me/Pictures/IMG_0412.heic', trashed: 'IMG_0412.heic', kb: 3072 })
  engine(on, [], undefined, argv => {
    if (!String(argv[0]).endsWith('/tidy-trash')) return undefined
    if (argv[1] === '--list') return restored.length ? '' : item + '\n'
    if (argv[1] === '--open') {
      opened.push(argv[2]!)
      return ''
    }
    if (argv[1] === '--restore') {
      restored.push(argv[2]!)
      return 'restored /home/me/Pictures/IMG_0412.heic\n'
    }
    return ''
  })
  await start($)
  const ui = await $.ui.mount({
    plugin: 'tidy', component: 'Pane', requestId: 'tidy', surface: 'terminal',
    props: { title: 'Tidy', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 80 }, view: {} },
  } as any)
  expect((await ui.find({ type: 'Text', text: /^IMG_0412\.heic$/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /3\.0 MB · from/ }))?.text).toContain('Pictures')
  await ui.press({ key: 'preview-1797480000-IMG_0412.heic' })
  await new Promise<void>(res => setTimeout(() => res(), 50))
  expect(opened).toEqual(['1797480000-IMG_0412.heic'])
  expect(restored).toEqual([])
  await ui.press({ key: 'restore-1797480000-IMG_0412.heic' })
  await new Promise<void>(res => setTimeout(() => res(), 50))
  expect(restored).toEqual(['1797480000-IMG_0412.heic'])
  expect((await ui.find({ type: 'Text', text: /^Nothing\. Your own files go to the trash/ }))).toBeDefined()
  await ui.unmount()
})
