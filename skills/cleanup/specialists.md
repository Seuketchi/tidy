# Specialist tools: tested recipes

Read by the cleanup skill when the report's `tools` list has any of these. Use them to *find* and *preview* only: whatever they turn up still goes through the dry-run list, and the person's own files still go to the trash. Never use a tool's own delete (`czkawka_cli -D`, `gdu`'s interactive delete).

**gdu: what fills a disk.** Seconds for a whole home folder, where `du` takes minutes. Its sizes read `54.3 GiB`, which `sort -h` misreads, so normalise first:

```bash
gdu -n -p -c -x ~ | sed -E 's/^ *([0-9.]+) ([KMGT])iB/\1\2/; s/^ *([0-9.]+) B/\1/' | sort -rh | head -15
```

`-n` non-interactive, `-p` no progress bar, `-c` no colour, `-x` stay on one filesystem. Run it again on whatever leads the list (`~/.cache`, `~/.local/share`, `~/.config`). `dust -d 2 <dir>` or `ncdu -o - -x <dir>` (JSON) do the same where gdu is missing.

**czkawka_cli: duplicates in the person's own folders.** Pass each folder with its own `-d`, skip small files with `-m`, and write the groups to a file:

```bash
czkawka_cli dup -d ~/Pictures -d ~/Documents -d ~/Downloads -d ~/Desktop -m 100000 -f /tmp/dups.txt
```

Exit code 11 means it found duplicates (not an error); the file lists each group with its size. In the list, keep one copy per group and offer the rest to `tidy-trash`, with these rules:

- **Only loose copies go.** Offer a copy only when it sits loose in Downloads, Desktop, Pictures, an archive folder or a chat app's download folder (ViberDownloads, Telegram Desktop). Leave alone duplicates inside a project or a structured folder (`src/`, `assets/`, `fonts/`, `bak/`, `send/`, `export/`, anything in a git repository): those are usually on purpose, and removing one can break a build or a hand-off.
- **Which to keep:** the name without a copy suffix, then the one in the folder the person works from over an archive, then the oldest. A copy suffix is `_1` or `_2`, ` (1)`, or ` copy` right before the extension. Long numbers (`_1627518103`) are timestamps, not suffixes, and a version number is not one either: `Specs 1.8.pdf` is the original of `Specs 1_1.8.pdf`. Read each pick in the list before trashing. `czkawka_cli image -d <dir>` finds similar photos and `czkawka_cli big -d <dir>` the biggest files, the same way.

**bleachbit: app caches it knows are safe to clear.** Preview each cleaner on its own to get its size, and leave out apps that are running (`pgrep -x chrome`, `pgrep -f discord`, `pgrep -f firefox`): their caches are in use.

```bash
for c in firefox.cache discord.cache thumbnails.cache; do
  printf '%-18s ' "$c"; bleachbit --preview "$c" | grep 'Disk space to be recovered' | sed 's/.*: //'
done
```

`bleachbit --list-cleaners` names them all (browsers, chat apps, `thumbnails`, `java`, `vim` and more). Clean only the picked ones, with `bleachbit --clean <cleaner…>`. Cleaners for `apt`, `journald` and `snap` need root: those go in the sudo bin.

`kondo` lists build folders across many languages; tidy's own deep scan covers the common ones, so it is a bonus.

When one would have helped and is missing, say so in one line with the install command (Debian and Ubuntu: `sudo apt install gdu czkawka-cli bleachbit`; macOS: `brew install gdu czkawka`, as BleachBit has no macOS version), and carry on without it.

