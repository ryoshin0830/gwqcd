# CLAUDE.md

Guidance for any AI agent (Claude Code, Codex, opencode, etc.) that works
**inside** this repository.

This file is for **maintainers of `gwqcd`**. To USE gwqcd from an agent session,
see `.claude/skills/gwqcd/SKILL.md` and the "For scripts and AI agents" section
of `README.md` instead.

---

## What this package does

A small Node.js CLI (zero runtime dependencies) that:

1. Finds worktrees by walking gwq's base directory, ghq roots for the
   `.claude/worktrees` inside their repositories, `~/.herdr/worktrees`,
   `$CODEX_HOME/worktrees` (default `~/.codex/worktrees`), and
   `~/orca/workspaces`. It supplements these
   with `gwq list -g --json` only if the gwq base directory cannot be walked. With
   `--local` it asks `git worktree list --porcelain` instead.
2. Picks one worktree — interactively via `fzf`, or non-interactively via
   `fzf --filter`.
3. Prints the chosen path: as a `cd "…"` box (default), one bare line
   (`--quiet`), or one line of JSON (`--json`).
4. Emits a shell function on `--init <shell>` so the *shell* performs the `cd`.

CLI/discovery behavior: `bin/gwqcd.mjs`. Interactive row formatting and safe
Git preview entry point: `bin/picker.mjs`.

Sibling packages built to the same contract: `ghqcd`, `gwqpull`, `ghnew`. The
invariants below are deliberately near-identical to `ghqcd`'s; when you change
one, check whether the other needs the same change.

---

## Invariants (do not break)

### I1. stdout / stderr discipline

- **stdout** is for machine-readable output **only**: the `--quiet` path, the
  `--json` payload, the `--list` lines, the `--init` shell snippet, and the
  `--help`/`--version` body.
- **stderr** is for everything else: the branch line, the `cd` box, the keypress
  prompt, ANSI cursor restore, every error message.
- `gwqcd > out.txt` MUST leave the human-facing box on the terminal and
  `out.txt` empty.

This is not cosmetic. `--quiet` stdout is consumed by `$(…)` inside the
generated shell function; anything else on that stream becomes part of the path
the shell tries to `cd` into.

### I1b. git is a dependency even though it is never called directly

`gwq list --json` exits **0** printing "No worktrees found" without it, which this tool would faithfully relay as an empty list — telling someone with 44 worktrees that they have none. So `git` is checked with the others, and the user gets "install git"
instead of a puzzle. Verified by removing git from PATH; there is a test.

### I2. `--init` is a flag, not a subcommand

`gwqcd init zsh` would be ambiguous in the sibling `gwqpull`, whose positional is
a repository spec. All four tools in this family therefore spell it
`--init <shell>`. Do not "fix" this to match zoxide.

### I3. The generated function resolves its binary in three steps

`PATH` → the absolute path of the script that generated the snippet →
`npx -y gwqcd@<version>`. Each step exists for a reason:

- **PATH first** so a global install wins and picks up upgrades.
- **Baked path second** so `eval "$(npx -y gwqcd --init zsh)"` works at all.
- **npx last** because npm garbage-collects `~/.npm/_npx/<hash>/`, and without
  this step the user's shell silently loses the command.

The lookup MUST be PATH-only (`whence -p` / `type -P` / `command -s`). The
emitted function shares its name with the binary by default, so a
function-aware lookup (`command -v`, `which` in some shells) finds the function
and recurses until the shell dies.

### I4. fzf's UI does not travel on stdout

`fzf` draws on `/dev/tty` and writes only the selection to stdout. That is why
the interactive picker still works when our own stdout is a pipe — which is the
normal case, since the shell function captures it. Spawn fzf with
`stdio: ['pipe', 'pipe', 'inherit']` and never with `'inherit'` on fd 1.

### I5. `--quiet` stays interactive; `--json` does not

`--quiet` is the shell function's mode: it must still open the fzf UI. Only
`--json` — and the absence of any TTY — forces the non-interactive
`fzf --filter` path. Do not collapse the two into one "non-interactive" flag.

`isNonInteractive` gates our *own* prompts (the brew-install confirm, the
clipboard keypress), never fzf.

### I6. Cancelling is not an error

fzf exits 130 on Esc / Ctrl-C. `die('E_INTERRUPTED', …)` deliberately writes
**nothing** to stderr in non-JSON mode: cancelling the picker is the single most
common way this program ends, and a red line above the user's next prompt every
time is noise. The exit code still propagates.

### I7. `gwq list --json` is not always JSON

With no worktrees, gwq abandons the `--json` contract and prints a plain-text
sentence. The zsh original coped by piping both gwq and jq through
`2>/dev/null`, which also swallowed real failures.

`gwqListJson()` keeps the three cases apart:

- exit 0 and output that does not start with `[` → **empty list**
- exit 0 and output that starts with `[` but does not parse → **`E_GWQ`**, because
  that is gwq breaking its own contract and silence would hide it
- non-zero exit → **`E_GWQ`**, except `--local` outside a repository (`not a git
  repository` on stderr), which is a normal miss and yields an empty list

Do not collapse these back into one `catch {}`.

### I7b. Worktrees are found by walking gwq's base directory, not by `gwq list -g`

`gwq list -g` walks the base directory and shells out to git for every entry it
finds — including files inside worktrees and nested submodule checkouts. On 44
worktrees that measured **7.6 seconds**, against 0.1s for `ghq list -p`, which
is exactly why gwqcd felt broken next to ghqcd and why it was reported.

gwq's own rule for `-g` is "all worktrees in the configured base directory", so
that rule is what is implemented here:

Measured 2026-08-14, on 44 worktrees:

| step | cost |
| --- | --- |
| `gwq config get worktree.basedir` (tilde expanded by us) | 41ms |
| `walkWorktrees()` — prune at the first `.git`, never descend into one | 12ms |
| `resolveMeta()` — one `git rev-parse` per worktree, 16 at a time | 231ms |

272ms worst case; the interactive path needed no metadata and landed near 50ms.

Those are a historical record, kept because they are the argument I7b was
accepted on. **Do not read them as current.** Re-measured on 2026-09-09 with
probes inside the binary, `gwq config get` is 11ms rather than 41ms, and a jump
is about 150ms rather than 50ms — see I7c for the numbers that hold today.
Verified field-by-field against `gwq list -g --json`: all 43 entries identical
on branch, commit and isMain. The 44th is a submodule checkout nested inside a
worktree — its own repository, not somewhere to cd.

Metadata is lazy in noninteractive modes: `--quiet` pays for none unless a
filter needs it, a JSON pick pays for one, and `--list --json` / `--no-main`
pay for all. Interactive picking resolves all filtered candidates with the
existing bounded concurrency before fzf, so branch names are searchable.

`--local` asks `git worktree list --porcelain` directly. `gwqListJson()` remains
as the fallback for when gwq will not name its base directory or the directory
is gone — slow but correct, and it keeps exotic configurations working.

**The argument order in `revParse` is load-bearing.** `--abbrev-ref` applies to
every rev that follows it, so `rev-parse --abbrev-ref HEAD HEAD` returns the
branch name twice. The sha must be asked for first; the first cut of this
shipped the branch name in the `commit` field.

### I7c. Original three roots, and ghq is walked for what is *inside* it

This section records the 2026-09-09 design. I7f adds the Codex root.

`claude -w` creates a real linked worktree at `<repo>/.claude/worktrees/<slug>`
— inside the main worktree, which is the one place I7b's walk refuses to enter.
herdr creates one at `~/.herdr/worktrees/<repo>/<slug>`. Eleven and one
respectively on the machine this was measured on, all of them invisible to
`gwq`.

So discovery walks three roots:

| root | resolution | `emitAs` |
| --- | --- | --- |
| gwq basedir | `gwq config get worktree.basedir` | `gwq` |
| ghq root | `ghq root --all`, else `$GHQ_ROOT`, else `~/ghq` | **null** |
| herdr root | `~/.herdr/worktrees` | `herdr` |

**`--all` on `ghq root` is not optional.** Plain `ghq root` prints only the
*primary* root, so with two `ghq.root` entries configured every agent worktree
under the second one was invisible — no warning, exit 0. That is the failure
class I1b exists to prevent, and it shipped in the first cut of I7c because the
comment claimed multi-root support that only the `$GHQ_ROOT` fallback actually
had. An ghq too old for the flag exits non-zero, `capture` returns null, and
the fallbacks take over. There is a test with two roots configured.

`emitAs: null` on the ghq root is load-bearing. That root is walked to find the
`.claude/worktrees` inside its repositories; emitting the pruned directory
itself would add 44 main clones to the list and make `gwqcd` a worse `ghqcd`.
There is a test asserting the main clone does not appear.

**`emitAs` alone does not hold that guarantee, and the fix has to be narrow.**
If `worktree.basedir` is an ancestor of an ghq root — or the same directory —
the *gwq* walk reaches those main clones and emits them. Reordering the roots
cannot help: an `emitAs: null` root records nothing, so it never wins the
first-writer race. So a pruned directory under a peek-only root is suppressed
**only when it is a main clone**. Suppressing everything under the root instead
is the mistake I7c warns about two paragraphs down — a `worktree.basedir`
configured *inside* the ghq root holds real gwq worktrees, and the broad test
deletes all of them. Both directions have tests, and both mutations are killed.

**"Is `.git` a directory" is not the way to answer that, and two cuts of this
got it wrong.** A `readdir` Dirent is `lstat`, so a `.git` symlinked to a git
directory reports `isDirectory()` false. Worse, `git init --separate-git-dir`
puts a plain **regular file** in a *main* clone — no symlink anywhere, and it
is what dotfile managers produce. Both leaked the clone, and the payload then
contradicted itself: `isMain: true` from `rev-parse --git-dir` beside a Dirent
test that had said otherwise, with `--no-main` quietly deleting the evidence.

The answer is git's own invariant: **only a linked worktree's `.git` names a
path inside `<repo>/.git/worktrees/`.** `isLinkedWorktree()` reads the file and
applies the same regex `metaFromRevParse` applies to `rev-parse --git-dir`, so
the two can no longer disagree. A directory, or a symlink to one, throws EISDIR
and reads as a main clone, which is what it is. It runs only for directories
under a peek-only root — a handful, never the hot path — and the `emitAs` check
short-circuits ahead of it. Computing the suppression eagerly read 44 `.git`
files on this machine and discarded every one, because the only peek-only root
is the ghq root and its walk emits nothing. Instrumented after the fix: zero
reads. Tests cover the plain, the symlinked and the `--separate-git-dir` shapes.

The shared regex carries a shared blind spot: it wants a literal `.git` path
component, so a linked worktree of a `--separate-git-dir` or bare host —
`gitdir: …/gitdirs/host.git/worktrees/feat` — reads as a main clone and is
suppressed under a peek-only root. `metaFromRevParse` calls that same worktree
`isMain: true`, so the two still agree, which was the goal; and it takes the
basedir-ancestor configuration to matter at all. Closing it needs a second
signal and a syscall. Documented rather than chased.

**A bare repository is pruned.** `ghq get --bare` is a real flag, and a bare
repo has no `.git` at all, so the walk used to descend its object store to the
depth guard: measured at +40ms for one repo with a full 256-directory loose
fanout. `looksBare()` recognises `HEAD` plus `objects` plus `refs` from entries
already in hand, at no syscall cost, and measured *faster* than descending:
0.15s to 0.10s with the fanout present. No false positive is constructible —
those three together occur only in a git directory, and the walk never enters
one because it prunes at `.git` first.

The blind spot this accepts is that nothing *inside* a bare directory is found:
not an agent worktree planted there, and not a worktree checked out at
`repo.git/main`. A bare repo has no working tree, so `claude -w` cannot run
there; the second case is a real if unusual layout. The test asserts nothing
inside one is ever listed.

The peek happens at the moment of pruning, at every root, and recurses into a
found worktree's own `.claude/worktrees` because an agent can start an agent.
Only a child with a `.git` of its own counts — `.claude/worktrees` also holds
notes and scratch files.

**Agent generations are counted separately from directory depth.** The two
shared one counter at first, so the budget for agent nesting was whatever the
walk had left over: the same ten-deep chain truncated at six under the ghq root
and at five inside a gwq worktree, silently, for a reason with nothing to do
with agents. `MAX_AGENT_GENERATIONS` is its own limit now, and a test builds
two identical chains — one in a shallow repository, one four levels down — and
requires both to come back whole.

Overlap between roots is resolved by a first-writer-wins map keyed by path, and
deliberately **not** by skipping a root nested inside another. Skipping looks
tidier and is wrong: a `worktree.basedir` configured under the ghq root is the
root that would be skipped, and every gwq worktree would vanish from the
listing. A root that contributes nothing costs one wasted `readdir`. There is a
test for each direction of the overlap and one for the same directory named
twice.

### I7d. The `gwq list -g --json` fallback supplements; it does not replace

The last resort is reached on exactly one condition: **the gwq base directory
could not be walked** — gwq would not name it, it is gone, or it cannot be
read. That last clause is the whole point of the condition and was wrong once:
`usableRoots` decided from `realpath`, which succeeds on a `worktree.basedir`
typo'd onto a regular file and on a `chmod 000` directory. Both then threw from
`readdir`, walked to zero entries, counted as a usable gwq root and suppressed
the fallback — losing every gwq worktree silently while a herdr worktree kept
the list non-empty. Exactly the bug below, by ENOTDIR and EACCES instead of
ENOENT. A root is usable only once its `readdir` has succeeded, and there is a
test for each errno. Two other framings
were tried and both were silent wrong answers:

- *"fall back when nothing was found at all."* One herdr worktree makes the
  list non-empty, so a machine whose basedir had vanished lost every gwq
  worktree and said nothing.
- *"fall back whenever the gwq walk found nothing."* An empty but walkable
  basedir is a truthful empty gwq source, and this routes an ordinary machine
  into the 43-second call.

When it does run, its entries are merged into what the roots already found
rather than replacing them, first-writer-wins as everywhere else.

Its rows are labelled `gwq` by default rather than `other`: they came out of
`gwq list -g`, so gwq is where they live even when it would not name the
directory. Only labels a path can prove on its own override that — the
`.claude/worktrees` segment, or sitting under the herdr root — because
`gwq list -g` walks the basedir and therefore reports agent worktrees nested
inside gwq worktrees too. Labelling those `gwq` contradicted `--help`'s promise
that `--source gwq` hides agent worktrees.

### I7e. Child stdout is decoded once, not per chunk

`capture()` and `revParse()` collect `Buffer`s and `Buffer.concat` them before
`toString('utf8')`. `out += d` decodes each chunk independently, so a multi-byte
character straddling a chunk boundary is replaced with `U+FFFD`. Demonstrated on
a branch name in Japanese: two characters destroyed in 66KB. Branch names and
worktree paths are user text; do not reintroduce string concatenation here.

`gwq config get` and `ghq root` run concurrently, so the added wall-clock is
the slower of the two rather than their sum:

Measured inside the real binary with `performance.now()` probes around
`ensureTool` and `discoverWorktrees`, medians of six `--list` runs against this
machine's 44 repositories and 128 worktrees:

| step | cost |
| --- | --- |
| root resolution, `gwq config get` ‖ `ghq root --all` | 44ms |
| the three walks, including the `.claude` peeks | 42ms |
| **discovery, all three roots** | **94ms** |
| `ensureTool`, three sequential `--version` spawns | 38ms |
| for contrast, `gwq list -g --json` **today** | 43,756ms |

That last number was 7,600ms when I7b was written on 2026-08-14. The slow path
became six times worse in under a month as worktrees accumulated, which is the
strongest argument yet for not being on it.

End to end, a jump (`--quiet <query>`) is about 150ms. `--list --json`, which
pays one `rev-parse` per worktree sixteen at a time, is about 640ms. A bare
`node -e ''` accounts for 33ms of either.

Those are post-review figures, on 129 worktrees. Dropping the eager main-clone
read and pruning bare repositories took a jump from 180ms to 150ms and
`--list --json` from 870ms to 640ms; the earlier numbers are in this file's
history if the comparison ever matters.

**Where the time actually goes, and a correction.** An earlier draft of this
section claimed `ensureTool` dominated at "about 120ms of 220ms" and that
discovery cost 75ms. Both were wrong, and neither was measured — they were
inferred by subtracting component timings from a wall-clock total and then
written down as if probed. Instrumented, the order reverses: discovery is
80–98ms and `ensureTool` is 36–71ms, in every run of every version since. Do
not trust a timing in this file that did not come from a probe.

The biggest single item inside discovery is **`ghq root --all`, at ~50ms
alone**, against `gwq config get` at 11ms. That is what makes the concurrency worth
having, and also worth less than it sounds: running the two together saves
about 8ms, because one of them is nearly free. The real win available here is
not spawning `ghq root` at all — ghq's own resolution is `$GHQ_ROOT`, then
`git config --get-all ghq.root`, then `~/ghq`, and reading that cascade
ourselves costs about 11ms. I7c rejected it on the ground that ghq is the
authority for its own roots. That trade is worth revisiting if 40ms starts to
matter.

Making `ensureTool`'s three checks concurrent would save roughly 30ms. It is
not free either: the order is what makes the error name the right tool (git is
checked first for the I1b reason, and there is a test asserting that), so the
checks may overlap but the *reporting* must stay ordered.

**ghq is an optional dependency and must stay out of `ensureTool`.** I1b
requires git because without it gwq reports zero worktrees to someone who has
44 — a wrong answer, delivered silently. Missing ghq is not that failure: it
means there is no ghq tree to search, so the `claude` source is empty and every
other source returns exactly what it returned before. Degrading to correct
behavior does not deserve exit 127.

Adding a root that falls back to `~/ghq` is also what made the suite
non-hermetic, twice over: the tests began walking the developer's real 44
repositories, through that fallback and through a real `ghq` leaking in on
`PATH` behind the shim directory. `run()` now pins `PATH` to the shim directory
plus the system directories git lives in, hands every child a fresh empty
`HOME` unless a fixture supplies one, and deletes `GHQ_ROOT` for the same
reason it already deleted `FORCE_COLOR`.

### I7f. Codex is another discovery root, including detached worktrees

`codexRoot()` resolves nonempty `CODEX_HOME` (with tilde expansion), falling
back to `~/.codex`, then appends `worktrees`. Reuse `usableRoots()` and the
bounded walker; an absent or unreadable Codex root is optional and does not
change gwq's fallback rules. No Codex subprocess or new dependency is needed.

Sources now include `codex`. Global merging recognizes the canonical Codex
prefix even when the gwq walk reaches it first, preserving candidate order
and deduplication. `sourceRoots()` gives that prefix precedence for local and
fallback classification too. Explicit nested `.claude/worktrees` entries
retain `claude` as the more specific source.

Detached worktrees have `branch: ""`; resolve their commit and `isMain` through
the existing Git metadata path. The directory's opaque ID is not a branch.
Clear inherited `CODEX_HOME` in test `run()` before applying fixture overrides.

Live verification on 2026-09-14 found two Codex entries, including the reported
`4e86/general`, for 141 total (124 gwq, 14 claude, 1 herdr, 2 codex). Six
whole-command `--list` runs had median 196.5ms against 224.5ms before the
change. These measurements include startup and dependency checks, and do not
prove a speedup or an isolated discovery cost.

### I7g. Orca is another discovery root

`orcaRoot()` is `~/orca/workspaces`; Orca puts a linked worktree at
`<root>/<repo>/<workspace>`, where the workspace name is free text (often
Japanese) unrelated to the branch. It shares Codex's canonical-prefix labelling
so a gwq basedir that contains it still reports `orca`.

`<root>/.orca-preparing/<id>` holds real worktrees Orca stages before they
become a workspace. Global discovery skips them; `--local` still lists them,
because git does.

### I8. The branch name comes from git, not from the path

`feat/login` is checked out in a directory named `feat-login`. The slug is
lossy, so `branch` must be carried from the payload through to the output —
never re-derived from the path. This is the concrete thing the old
`jq -r '.[].path'` pipeline threw away.

Both sources added in I7c make this sharper, and both were verified on real
worktrees:

- `claude -w` puts branch `fix/editor-chat-domain-guide` in a directory called
  `drifting-giggling-pond`. There is no relationship between the two at all.
- One `agent-<hash>` worktree is on a detached HEAD and has no branch, so
  `branch` is `""`.
- herdr flattens `worktree/brave-meadow-2b28` to `worktree-brave-meadow-2b28`.
  That is I8's original failure re-run on a second tool.

### I8b. The function must not capture output that is not a path

Every flag whose result goes to stdout has to be passed through uncaptured:
`-h`, `--help`, `-V`, `--version`, `--init`, `--list`, `--json`. The wrapper adds
`--quiet`, so `--json` would additionally collide with it and error out.

This shipped broken in every one of these packages and was only found by running
the emitted function rather than syntax-checking it — `zsh -n` is perfectly happy
with a function that cds into a help page. There are tests now that install the
function in zsh, bash and fish and run `--version` and `--help` through it.

### I8c. The install snippet must say `command`

The emitted function shares its name with the binary, so `eval "$(gwqcd --init
zsh)"` in `~/.zshrc` resolves to the *function* on every re-source after the
first. A stale function then captures the `--init` output and hands it to `cd`:

    gwqcd:cd:5: no such file or directory: # gwqcd 0.2.1 — zsh integration\n…

Reported by a user running `source ~/.zshrc` after an upgrade. `command` skips
functions and goes to PATH, which makes re-sourcing idempotent no matter what is
already defined. The npx form (`eval "$(npx -y gwqcd --init zsh)"`) never had the
problem, because npx is not the function.

The generated snippet's own header comment shows the `command` form too — it is
the line people copy.

### I9. `--json` schema (external contract)

Selection:

```json
{
  "schemaVersion": 1,
  "path":          "<absolute-worktree-path>",
  "branch":        "<ref name, may contain slashes>",
  "commit":        "<full commit hash>",
  "isMain":        true | false,
  "source":        "gwq" | "claude" | "herdr" | "codex" | "orca" | "other",
  "matches":       <number of candidates the query matched>
}
```

Listing (`--list --json`):

```json
{
  "schemaVersion": 1,
  "count":         <number>,
  "worktrees":     [{ "path": "…", "branch": "…", "commit": "…", "isMain": false, "source": "gwq" }]
}
```

Error (stderr, exit ≠ 0):

```json
{ "schemaVersion": 1, "error": { "code": "E_*", "message": "…" }, "exitCode": <number> }
```

Note the rename from gwq's own field names: `commit_hash` → `commit`,
`is_main` → `isMain`. Our schema is camelCase and independent of gwq's; do not
pass gwq's objects through untranslated.

`matches` exists so a caller can detect that it got the best-scoring candidate
of several rather than a unique hit. Adding fields is fine; removing or
renaming requires a `schemaVersion` bump. `source` was added in 0.3.0 under
exactly that rule, which is why `schemaVersion` is still 1.

`source` is assigned at discovery time and never re-derived from the path
afterwards — except under `--local`, where git reports paths without any notion
of provenance and the roots have to be recognised by shape. There the `.claude`
test comes first, because a `claude -w` worktree inside a gwq worktree is under
the gwq base directory too and the innermost convention is the one that made
the directory. That labelling costs a `gwq config get`, so it is skipped unless
a label is about to be printed or filtered on.

stderr *carries* the error line; it is not exclusively JSON. Node warnings and
child diagnostics share the stream. Consumers — including our own tests — must
select the line starting with `{`, never parse the whole stream.

### I10. Exit codes

| Code | Constant        | Meaning                                          |
|------|-----------------|--------------------------------------------------|
| 0    | —               | success                                          |
| 1    | `E_VALIDATION`  | flag conflict, extra positional, parseArgs error |
| 1    | `E_GWQ`         | gwq failed, or broke its own `--json` contract   |
| 1    | `E_FZF`         | fzf could not be run, or exited unexpectedly     |
| 2    | `E_NO_MATCH`    | no worktrees, or the query matched none          |
| 3    | `E_AMBIGUOUS`   | non-interactive with no query                    |
| 127  | `E_DEPS`        | `git`/`gwq`/`fzf` missing, or install declined   |
| 130  | `E_INTERRUPTED` | Esc / Ctrl-C                                     |

### I11. Zero runtime dependencies

`ghnew` depends on `@inquirer/prompts`; this package deliberately does not.
`gwqcd` runs on the interactive hot path — every dependency is npx cold-start
latency and typosquat surface. The one prompt we need (`confirmYesNo`) is
fifteen lines over the raw-mode keypress reader we already have.

`jq` is likewise gone: it was a hard runtime dependency of the zsh original and
is now `JSON.parse`.

### I12. Raw mode cleanup

`process.stdin.setRawMode(true)` is guarded by `stdin.isTTY`. Cleanup runs on
`exit`, `SIGTERM`, `SIGHUP`, `uncaughtException`, and inside `try/finally`.
Cursor restore (`\x1b[?25h`) is guarded by `stderr.isTTY` to prevent escape
bytes leaking into files.

### I13. Engines

`engines.node >= 20.12.0` for `node:util` `parseArgs` and import attributes in
the tests. Do not lower.

---

## Do NOT

- Add `preinstall` / `postinstall` scripts to `package.json` (Shai-Hulud worm
  infection vector). `npm install --ignore-scripts` must work.
- Remove `.claude/` or `CLAUDE.md` from `.npmignore`. Those files are for agents
  and maintainers, not end users; bundling them inflates the tarball and widens
  the typosquat blast radius.
- Use `console.log` for human output. Use `stderr.write(...)`. `console.log`
  goes to stdout and violates I1.
- Reintroduce a `jq` dependency, or any runtime dependency (see I11).
- Skip the TTY guard before `setRawMode`. It throws on non-TTY streams.
- Reintroduce a `const VERSION = '…'` literal. `npm version` only bumps the
  manifest, so a literal drifts and `--version` names a build nobody is running.

---

## Release workflow

```sh
git add -A && git commit -m "feat: …"
npm pack --dry-run          # must not contain .claude/, CLAUDE.md, test/, .git/
npm version patch           # or minor / major — commits and tags
git push --follow-tags      # pushing main fires .github/workflows/publish.yml
gh run watch                # optional; the publish happens in CI
npx -y gwqcd@latest --version
```

**Do not run `npm publish` by hand.** **Every push to main releases.** CI runs
the suite, then publishes whatever `package.json` says — raising patch itself,
and committing that bump back to main, when the version there has already
shipped. Bump manually first (`npm version minor`) to choose a number; forget,
and you still shipped at +patch. Re-run a failure with
`gh workflow run publish.yml` — there is nothing to undo and no tag to move.

Because every push releases, treat main as the publish button: docs fixes and
test tweaks land as real versions. That is deliberate.

Commit-message footgun: GitHub reads **every line** of a push's HEAD message,
not just the subject, and skips the whole event when any of them carries a CI
skip token. Never write the token in prose; say "the skip token" instead. The
bot's own releases use it legitimately, which is why they never fan out.

CI publishes with npm trusted publishing (OIDC): no npm token exists on any
laptop or in this repository's secrets, and no release needs a browser or a
passkey. One-time setup per package, on npmjs.com → the package → Settings →
Trusted Publisher: GitHub Actions, owner `ryoshin0830`, repository `gwqcd`,
workflow filename `publish.yml`, allowed action `npm publish`.

The developer machine's `.npmrc` points `registry=` at a private mirror, so
anything run locally against npmjs.org needs
`--registry=https://registry.npmjs.org`. CI has no such mirror.

---

## Testing

`npm test` runs `test/cli.test.mjs` (`node:test`, no network, no TTY) with `gwq`
and `fzf` shims on `PATH`. It covers every code path reachable without a
terminal — including all four I7 branches and the I8 branch-name case — plus
`zsh -n` / `bash -n` / `fish -n` syntax checks on the `--init` output.

**Tests must be hermetic against the developer's own environment.** `run()`
deletes `FORCE_COLOR` from the child env because we set `NO_COLOR`, and node
warns to stderr when it sees both — which made the suite fail on a machine that
exported `FORCE_COLOR`, and only at `npm publish` time via `prepublishOnly`.
Assertions that stderr is empty go through `ourStderr()`, which strips
`(node:NNN) Warning:` lines first. Never assert on raw `r.stderr` being `''`:
stderr is a shared stream, and node's warnings are not ours to control.

The interactive fzf UI cannot be tested there. Run these by hand:

| Scenario | Command | Expect |
| --- | --- | --- |
| Interactive pick | `gwqcd` | fzf opens, Enter lands the shell in the worktree |
| Unique query | `gwqcd <unique>` | lands with no keystroke (`--select-1`) |
| Cancel | `gwqcd`, press Esc | exit 130, shell stays put, no error line |
| Ctrl-C | `gwqcd`, press Ctrl-C | exit 130, cursor restored |
| Preview pane | `gwqcd` | right pane shows `git log --oneline -10` |
| Agent worktree pick | `gwqcd drifting` | lands in a `claude -w` worktree |
| Quiet picker | `gwqcd --source gwq` | no `.claude/worktrees` entries in fzf |
| `--local` inside a repo | `gwqcd --local --list` | only that repo's worktrees |
| `--local` outside a repo | `gwqcd --local --list` | "no worktrees", exit 2 |
| npx one-shot | `npx gwqcd <q>` | branch line + box, `c` copies the cd command |
| Stdout separation | `gwqcd login > out.txt` | box on terminal, `out.txt` empty |
| No fzf | `PATH=/usr/bin gwqcd` | offers `brew install fzf`, exit 127 if declined |
| Reinstall drift | delete `~/.npm/_npx`, then `gwqcd` | still works via the npx fallback (I3) |

A pty harness (`script -q /dev/null zsh -c '…'`) can automate the `--select-1`
case, and that one is worth running after touching I3 or I4. Do **not** try to
drive the interactive fzf UI by piping keystrokes into `script` — fzf reads
`/dev/tty`, the writes do not reach it, and the harness hangs until killed.

---

## Where things live

- `bin/gwqcd.mjs` — the entire CLI (ESM, top-level await OK).
- `package.json` — `bin.gwqcd`, `engines.node`, `files`, `prepublishOnly`.
- `.npmignore` — defense-in-depth complement to `files`.
- `.claude/skills/gwqcd/SKILL.md` — agent USE contract. Changing it is a
  user-visible interface change; document it in the commit.
- `README.md` — end-user docs.
- `test/cli.test.mjs` — shim-based CLI tests.
- `docs/superpowers/specs/` and `docs/superpowers/plans/` — design and
  implementation records. Excluded from the tarball by `files` and by
  `.npmignore`.

---

## Things that are intentionally NOT here

- **Creating worktrees.** `gwqcd` navigates; `gwqpull` creates. Keep the split.
- **Deleting worktrees.** `gwq remove` exists and is destructive; wrapping it
  behind a fuzzy picker is a foot-gun.
- **Cleaning up finished agent worktrees.** `--source claude` makes the list
  trivial to produce, which is exactly why the deletion is not automated here.
  See `gwq remove` above.
- **Repositories outside ghq's root.** A `~/dev/project` with agent worktrees
  inside it is not found. `gwqcd` is a ghq and gwq tool; `--help` says where it
  looks.
- **A prompt library, a logger, or a clipboard package.** See I11.
- **Telemetry / analytics.**

## Interactive picker contract

Display actual Git branches, `detached@<8-char SHA>`, or `(unavailable)` before
home-shortened paths. Keep complete labels, with fzf tab stops for Unicode.
Use the bottom preview for full path/branch/commit/log; Ctrl-/ toggles it and
terminals below 24 rows start with it hidden. Honor NO_COLOR / --no-color.

Rows carry hidden base64url keys; resolve selection through the original path
map. Never reconstruct navigation paths from rendered text. Preview decodes
its key and passes the exact path as a Git argument, never as shell source.
Escape terminal controls in labels and Git history. Interactive queries match
visible branch/path fields; machine output and noninteractive matching remain
unchanged. CLI tests use a TTY preload and recording fzf stub; actual keyboard
behavior and layout require the Docker/tmux verification.
