---
name: cleanup
description: Clean up a machine (this one, or one reached over SSH) - disk, memory hogs, build output, caches, finished git worktrees, Downloads and Desktop clutter. Use when the person says clean up, tidy, free space, the disk is full, what's eating memory or disk, or after an out-of-memory crash. Measures first, shows a dry-run list, deletes only what the person picks.
---

# Tidy

Clean up one machine in four steps. Never skip step 3: nothing is deleted before the person has seen the list and picked from it.

The tidy plugin's system-prompt note names where its scripts are (`tidy-report`, `tidy-run`), the saved reports and the config. On another machine, run every command over SSH (`ssh HOST '…'`); `tidy-report` needs nothing installed there: `ssh HOST bash -s -- --deep 14 '~' < tidy-report`.

## 1. Measure

Start from the saved report for the machine, or run `tidy-report --deep <staleDays> <scanRoots…>` for a fresh one: disks (every filesystem holding `/` and home; a separate `/home` is often the full one), memory and swap, top memory users, out-of-memory kills in 24 hours (Linux), and what can be freed: build output untouched for N days and finished worktrees.

Then look closer where the numbers point:

```bash
du -xsh ~/* ~/.[!.]* 2>/dev/null | sort -rh | head -20        # what fills home
du -xsh ~/.cache/* 2>/dev/null | sort -rh | head               # caches (Linux)
du -xsh ~/Library/Caches/* 2>/dev/null | sort -rh | head       # caches (macOS)
docker system df 2>/dev/null                                    # images, containers, volumes
```

For memory, name the process, its parent chain and what started it (`ps -o pid,ppid,rss,etime,args`). On Linux, check `journalctl -k --since "24 hours ago" | grep -i 'killed process'` for crashes.

### Use the specialists when they are installed

Dedicated tools know their job better than a pass with `du`. The report's `tools` list says which are on the machine (`command -v <tool>` elsewhere). Use them to *find* and *preview* only: whatever they turn up still goes through step 3's list, and the person's own files still go to the trash. Never use a tool's own delete (`czkawka_cli -D`, `gdu`'s interactive delete). Each is optional: without it, carry on with `du` and `find`.

**gdu: what fills a disk.** Seconds for a whole home folder, where `du` takes minutes. Its sizes read `54.3 GiB`, which `sort -h` misreads, so normalise first:

```bash
gdu -n -p -c -x ~ | sed -E 's/^ *([0-9.]+) ([KMGT])iB/\1\2/; s/^ *([0-9.]+) B/\1/' | sort -rh | head -15
```

`-n` non-interactive, `-p` no progress bar, `-c` no colour, `-x` stay on one filesystem. Run it again on whatever leads the list (`~/.cache`, `~/.local/share`, `~/.config`). `dust -d 2 <dir>` or `ncdu -o - -x <dir>` (JSON) do the same where gdu is missing.

**czkawka_cli: duplicates in the person's own folders.** Pass each folder with its own `-d`, skip small files with `-m`, and write the groups to a file:

```bash
czkawka_cli dup -d ~/Pictures -d ~/Documents -d ~/Downloads -d ~/Desktop -m 100000 -f /tmp/dups.txt
```

Exit code 11 means it found duplicates (not an error); the file lists each group with its size. In the list, keep one copy per group and offer the rest to `tidy-trash`. Which to keep: the name without a copy suffix (`_1`, ` (1)`, `copy`), then the one in the folder the person works from (Documents, Downloads) over an archive, then the oldest. `czkawka_cli image -d <dir>` finds similar photos and `czkawka_cli big -d <dir>` the biggest files, the same way.

**bleachbit: app caches it knows are safe to clear.** Preview each cleaner on its own to get its size, and leave out apps that are running (`pgrep -x chrome`, `pgrep -f discord`, `pgrep -f firefox`): their caches are in use.

```bash
for c in firefox.cache discord.cache thumbnails.cache; do
  printf '%-18s ' "$c"; bleachbit --preview "$c" | grep 'Disk space to be recovered' | sed 's/.*: //'
done
```

`bleachbit --list-cleaners` names them all (browsers, chat apps, `thumbnails`, `java`, `vim` and more). Clean only the picked ones, with `bleachbit --clean <cleaner…>`. Cleaners for `apt`, `journald` and `snap` need root: those go in the sudo bin.

`kondo` lists build folders across many languages; tidy's own deep scan covers the common ones, so it is a bonus.

When one would have helped and is missing, say so in one line with the install command (Debian and Ubuntu: `sudo apt install gdu czkawka-cli bleachbit`; macOS: `brew install gdu czkawka`, as BleachBit has no macOS version), and carry on without it.

For memory: when the report shows out-of-memory kills and neither `earlyoom` nor `systemd-oomd` is running (`systemctl is-active earlyoom systemd-oomd`), suggest installing `earlyoom`. It frees memory before the machine freezes, all the time, not only while Claude is open.

## 2. Sort what you found into three bins

| Bin | Examples | How it goes |
| --- | --- | --- |
| Rebuildable | `target/`, `build/`, `.dart_tool/`, `node_modules/`, `.venv/`, `.next/`; caches (`~/.cache/*`, `~/Library/Caches/*`, `~/.gradle/caches`, `~/.npm/_cacache`, `~/.cargo/registry`); stopped containers, unused images; finished worktrees | `rm -rf`, `docker … prune`, `git worktree remove` |
| The person's own files | Downloads, Desktop, Documents, Pictures, Videos/Movies, Music, and anything in the config's `protect` | `tidy-trash <path>…`: to the trash, listed under "Recently removed" with Preview and Restore, emptied after `trashDays`. Never `rm` |
| Needs root | system logs (`journalctl --vacuum-size`), old snap revisions, package caches (`apt autoremove`, `dnf autoremove`, `brew cleanup`) | give the person the command to run with sudo themselves |

The plugin turns a plain `rm` of the person's files into `tidy-trash`, and refuses other ways of destroying them. That is on purpose: do not work around it.

## 3. Show the dry-run list, then wait

Print what would go, with sizes, grouped by bin, and ask which to remove in one question. "All" means everything on that list and nothing more.

Before listing anything as deletable, check it is not in use:

- A build folder or worktree is in use when a process runs inside it (`ls -l /proc/*/cwd` on Linux, `lsof +D <dir>` anywhere) or it changed in the last `staleDays` days. Keep those unless the person insists.
- Do not delete a package cache (`~/.pub-cache`, `~/.m2`, `~/.gradle/caches`) while a build or test that uses it is running (`pgrep -af 'gradle|flutter|dart|cargo|mvn|npm'`).
- Named Docker volumes can hold real data such as databases: list them, never prune them unasked. `docker volume prune` without `-a` touches anonymous volumes only.
- A file a running process holds open frees nothing when deleted: truncate it (`: > file`) instead.
- Worktrees: `git worktree remove` (never `--force`) refuses one with uncommitted changes. A worktree whose branch has commits that exist nowhere else: say so, and offer to save those branches first (`git bundle create <file> <branches…> --not --remotes`) before deleting them. Removing a worktree keeps its branch.

## 4. Delete, then report

One line per bin: what went and how much. End with the free space before and after, per disk.

## Traps

- Never hide errors (`2>/dev/null`) on a test that decides what gets deleted: a check that fails silently reads as "old" or "unused" and deletes everything. Dry-run the list and look at it.
- `find -newermt '7 days ago'` is GNU-only; prefer `find -mtime -7`, which works everywhere.
- A repository's `core.worktree` setting pointing into a temporary folder breaks every git command there once the folder is gone (`fatal: Invalid path`). Fix it with `git config --file <repo>/.git/config --unset core.worktree` after backing the file up, then check `git status` before touching anything else.
- Deleting a folder updates its parent's modification time: judge age by the files inside, not by folder times.
