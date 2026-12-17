# tidy

See what is filling your machines, and clean it up safely, from inside Claude Code.

- **A pane beside the chat** with every machine you use: disk and memory bars, processes killed for lack of memory, and how much old build output and how many finished git worktrees could go.
- **Any machine you can SSH into.** Nothing is installed there: the report script is piped over SSH.
- **A cleanup that asks first.** `/tidy` (or the pane's **Clean up** button) measures a machine, shows a dry-run list, and deletes only what you pick.
- **Your own files go to the trash, never straight to deletion.** When Claude runs `rm` on something in Downloads, Desktop, Documents, Pictures, Videos or Music, or on a photo or video anywhere, it moves to the trash instead. The pane lists it under **Recently removed** with **Preview** and **Restore**, and the trash empties what tidy put there after 30 days.
- **Guards on what Claude runs:**
  - Other ways of destroying your files (`find -delete`, a Python or Node delete, `rsync --delete`, `git clean`, moving them to `/tmp`, writing over them) are refused.
  - `git config core.worktree` is refused. It points a repository at another folder, and when that folder goes away every git command in the repository fails.
  - Builds and test runs (`gradle`, `mvn`, `cargo`, `flutter test`, `npm run build` and the like) run under a memory cap on Linux (half the machine's memory by default), so one runaway job dies alone instead of freezing the machine.
- **Alerts** when a machine runs low on memory, a disk passes 90%, or a process gets killed for lack of memory.

## How it works

```mermaid
flowchart LR
    subgraph machines["Your machines"]
        L["this machine<br/>every minute"]
        D["devbox<br/>every 30 min, over SSH"]
        S["homeserver<br/>every 30 min, over SSH"]
    end
    R["tidy-report<br/>read-only JSON"]
    P["Tidy pane<br/>+ alerts"]
    C["/tidy or Clean up"]
    M["measure"]
    X["dry-run list"]
    Y{"you pick"}
    Z["delete only<br/>what you picked"]

    L --> R
    D --> R
    S --> R
    R --> P
    P --> C --> M --> X --> Y --> Z
```

Every Bash command Claude runs passes the guards first:

```mermaid
flowchart LR
    B["Bash command"] --> G0{"rm of your files<br/>or photos?"}
    G0 -- yes --> T["moved to the trash<br/>Preview / Restore"]
    G0 -- no --> G1{"other delete of<br/>your files?"}
    G1 -- yes --> N1["refused"]
    G1 -- no --> G2{"git config<br/>core.worktree?"}
    G2 -- yes --> N2["refused"]
    G2 -- no --> G3{"build or test run?"}
    G3 -- yes --> W["runs under a<br/>memory cap"]
    G3 -- no --> OK["runs as is"]
```

## What it looks like

The pane, beside the chat (a real capture from a terminal session, two machines):

<img src="docs/pane.png" alt="The Tidy pane: two machines, each with disk and memory bars, processes killed for lack of memory, what can be freed, and the top memory users" width="463">

A cleanup with `/tidy devbox`, shortened:

```text
> /tidy devbox

devbox's /home is 79% full (33 GB free). Nothing was killed for lack
of memory in the last 24 hours.

Safe to delete (about 40 GB):
  Build output untouched for 14+ days, 191 folders      26.0 GB
  Docker images no container uses                        8.4 GB
  Caches: gradle 3.5, cargo 1.8, chrome 1.5, npm 0.7     7.5 GB

Keeping: build folders changed in the last 2 days (a build is running
in one of them), ~/.pub-cache, and Docker's 2 named volumes.

Which of these should I remove?

> all three

Removed 191 build folders, 31 unused images and the caches.
devbox /home: 79% -> 49% full (33 GB -> 77 GB free).
```

When Claude removes your own files, they land in the pane instead of being gone:

```text
Recently removed
card2.jpg                              [ Preview ] [ Restore ]
2m ago · 1.2 MB · from ~/Downloads
lease-agreement (1).pdf                [ Preview ] [ Restore ]
2m ago · 2.3 MB · from ~/Downloads
Emptied for good after 30 days.
```

And what a guard says to a delete it can't turn into a move:

```text
tidy: this would remove your own files (in Desktop, Documents, Downloads,
Music, Pictures, Videos, Movies, or photos and videos) with no way back.
Use `tidy-trash <path>…` instead: it moves them to the trash, where they
can be restored.
```

A report from `bin/tidy-report --deep 14 ~/code`, trimmed:

```json
{
  "host": "devbox",
  "os": "Linux",
  "disk": { "total": 168372236288, "used": 133147291648 },
  "disks": [
    { "mount": "/", "total": 57703313408, "used": 20249886720 },
    { "mount": "/home", "total": 168372236288, "used": 133147291648 }
  ],
  "mem": { "total": 24697036800, "avail": 7838273536 },
  "top": [{ "name": "figma-linux", "mb": 3769 }, { "name": "claude", "mb": 2508 }],
  "oom24h": 0,
  "reclaim": {
    "days": 14, "buildGB": 26.0, "buildDirs": 191, "worktreesGB": 0.3, "worktrees": 5,
    "biggest": [{ "path": "~/code/mobile-app/build", "gb": 6.9 }, { "path": "~/code/api/target", "gb": 5.0 }]
  }
}
```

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
| `memCapGB` | half the RAM | Memory cap for builds and test runs, in GB (never under 4 by default). An Android release build needs 10 or more. `0` turns it off. |
| `scanRoots` | `["~"]` | Where the deep scan looks. |
| `staleDays` | `14` | Build output and worktrees untouched this long count as reclaimable. |
| `collectMinutes` | `30` | How often other machines are asked. |
| `deepHours` | `6` | How often the deep scan runs. |
| `labels` | `{}` | Display names for machines, by host name: `{ "android-7f3a": "tablet" }`. `/tidy tablet` then works too. |
| `protectMedia` | `true` | Treat photos and videos as your own files wherever they are. |
| `trashDays` | `30` | Days before what tidy moved to the trash is emptied for good. |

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

## Works with the specialists

tidy is the safety layer, not a replacement for dedicated cleaners. When these are installed, the cleanup uses them to find and preview, then sends what they found through the same dry-run list and trash:

| Tool | For |
| --- | --- |
| [gdu](https://github.com/dundee/gdu), [dust](https://github.com/bootandy/dust), [ncdu](https://dev.yorhel.nl/ncdu) | what fills a disk, fast |
| [kondo](https://github.com/tbillington/kondo) | build folders across many languages |
| [BleachBit](https://www.bleachbit.org/) | app and system caches it knows are safe to clear |
| [Czkawka](https://github.com/qarmin/czkawka) | duplicate files and similar photos |
| [earlyoom](https://github.com/rfjakob/earlyoom) | suggested when a machine keeps running out of memory |

## What it never does

- Delete anything on its own. Every cleanup goes through a list you approve.
- Install anything on your other machines, or keep history and graphs. It shows the current state and what can be freed; long-term monitoring belongs in a monitoring stack.

## The scripts on their own

`bin/tidy-report`, `bin/tidy-run` and `bin/tidy-trash` work without Claude Code:

```bash
bin/tidy-report                          # JSON: disks, memory, swap, top memory users, OOM kills
bin/tidy-report --deep 14 ~/code         # also old build output and finished worktrees under ~/code
ssh devbox bash -s -- --deep 14 '~' < bin/tidy-report
bin/tidy-run -m 6G -- ./gradlew test     # run under a 6 GB memory cap (Linux with systemd)
bin/tidy-trash old-photo.jpg             # to the desktop trash (macOS: ~/.Trash), with a restore list
bin/tidy-trash --list                    # what tidy put there; --open ID previews, --restore ID puts back
```

## Development

```bash
claude plugin validate .
claude plugin test .
claude --plugin-dir .          # a session with this checkout loaded
```

## License

MIT
