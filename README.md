# tidy

See what is filling your machines, and clean it up safely, from inside Claude Code.

- **A pane beside the chat** with every machine you use: disk and memory bars, processes killed for lack of memory, and how much old build output and how many finished git worktrees could go.
- **Any machine you can SSH into.** Nothing is installed there: the report script is piped over SSH.
- **A cleanup that asks first.** `/tidy` (or the pane's **Clean up** button) measures a machine, shows a dry-run list, and deletes only what you pick.
- **Guards on what Claude runs:**
  - Deleting in your own folders (Downloads, Desktop, Documents, Pictures, Videos, Music) is refused, with a pointer to the trash instead.
  - `git config core.worktree` is refused. It points a repository at another folder, and when that folder goes away every git command in the repository fails.
  - Builds and test runs (`gradle`, `mvn`, `cargo`, `flutter test`, `npm run build` and the like) run under a memory cap on Linux, so one runaway job dies alone instead of freezing the machine.
- **Alerts** when a machine runs low on memory, a disk passes 90%, or a process gets killed for lack of memory.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install tidy --marketplace Seuketchi/tidy
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```bash
claude plugin install tidy --marketplace Seuketchi/tidy
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `Seuketchi/tidy`, then Add plugin.

## Use

| | |
| --- | --- |
| `/tidy` | Clean up this machine: measure, dry-run list, you pick, then delete. |
| `/tidy <machine>` | The same for one of your other machines, over SSH. |
| `/tidy-pane` | Open the pane (it opens by itself on a terminal 144 columns or wider). |
| **Collect now** / **Scan** | Ask every machine for a fresh report / run the deeper scan for old build output and finished worktrees. |

The pane updates this machine every minute, the other machines every 30 minutes, and the deep scan every 6 hours. Several Claude sessions share one set of reports, so they don't all ask at once.

## Configure

Everything works with no config. To add machines or change limits, create `~/.config/tidy/config.json` (see [`config.example.json`](config.example.json)):

| Key | Default | What it does |
| --- | --- | --- |
| `hosts` | `[]` | Other machines, as SSH host names. This machine is always included. |
| `protect` | `[]` | More folders where deleting is refused: names under home (`"Archive"`) or absolute paths. Added to Desktop, Documents, Downloads, Music, Pictures, Videos and Movies. `protectOnly` replaces that list. |
| `memAlertGB` | `3` | Alert when a machine has less memory available. |
| `diskAlertPercent` | `90` | Alert when a machine's fullest disk reaches this. |
| `memCapGB` | `8` | Memory cap for builds and test runs. `0` turns it off. |
| `scanRoots` | `["~"]` | Where the deep scan looks. |
| `staleDays` | `14` | Build output and worktrees untouched this long count as reclaimable. |
| `collectMinutes` | `30` | How often other machines are asked. |
| `deepHours` | `6` | How often the deep scan runs. |

Changes are read on the next collection, with no restart.

### Other machines

Each host must accept `ssh <host>` without a password prompt (a key, and the host already in `known_hosts`), because reports are collected in the background. Check with:

```bash
ssh -o BatchMode=yes <host> true && echo ok
```

The remote side needs only `bash`, the usual POSIX tools, and `git` for the worktree scan.

## Works on

- **Linux**: any distribution; systemd is optional. Memory caps need a systemd user session. Out-of-memory kills come from `journalctl`, or `dmesg` without systemd.
- **macOS**: reports, the pane, alerts, guards and cleanup. No memory caps, and no out-of-memory kill count, since macOS does not log them the same way.
- **Windows**: not supported.

## What it never does

- Delete anything on its own. Every cleanup goes through a list you approve.
- Install anything on your other machines, or keep history and graphs. It shows the current state and what can be freed; long-term monitoring belongs in a monitoring stack.

## The scripts on their own

`bin/tidy-report` and `bin/tidy-run` work without Claude Code:

```bash
bin/tidy-report                          # JSON: disks, memory, swap, top memory users, OOM kills
bin/tidy-report --deep 14 ~/code         # also old build output and finished worktrees under ~/code
ssh devbox bash -s -- --deep 14 '~' < bin/tidy-report
bin/tidy-run -m 6G -- ./gradlew test     # run under a 6 GB memory cap (Linux with systemd)
```

## Development

```bash
claude plugin validate .
claude plugin test .
claude --plugin-dir .          # a session with this checkout loaded
```

## License

MIT
