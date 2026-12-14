#!/usr/bin/env node
import { spawnSync, spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Buffer } from 'node:buffer';
import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join as joinPath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickerRows } from './picker.mjs';

// Read from package.json rather than a hand-maintained constant: `npm version`
// only bumps the manifest, so a literal here silently drifts and `--version`
// then reports a build the user isn't running.
const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const SCHEMA_VERSION = 1;
const PKG = 'gwqcd';
const SELF = fileURLToPath(import.meta.url);

const HELP = `${PKG} ${VERSION} — pick a git worktree with fzf and cd into it, wherever it lives.

USAGE
  ${PKG} [options] [<query>]
  eval "$(command ${PKG} --init zsh)"   # then \`${PKG}\` moves the shell itself

OPTIONS
  --init <shell>     print shell integration for zsh | bash | fish, then exit
  --cmd <name>       function name emitted by --init (default: ${PKG})
  --query <q>        initial fzf query (same as the positional argument)
  --local            only the current repository's worktrees (default: all)
  --no-main          hide main worktrees, leaving only linked ones
  --source <list>    comma-separated: gwq | claude | herdr | codex | orca | other | all (default: all)
  --list             print every candidate instead of picking one
  --json             stdout = 1-line JSON, never opens the fzf UI
  --quiet            stdout = path only (this is what the shell function uses)
  --no-color         disable ANSI colors (also respects NO_COLOR env)
  -h, --help         show this help
  -V, --version      show version

EXAMPLES
  ${PKG}                        fzf over every worktree on the machine
  ${PKG} rate-limit             fzf pre-filtered; auto-picks a unique match
  ${PKG} --local                only this repository's worktrees
  ${PKG} --list --no-main       every linked worktree, one path per line
  ${PKG} --json rate-limit      machine-readable best match
  ${PKG} --source gwq           a picker with no agent worktrees in it

WHERE IT LOOKS
  gwq      the directory named by \`gwq config get worktree.basedir\`
  claude   <repo>/.claude/worktrees/… for every repository under \`ghq root\`,
           and inside every worktree found above — what \`claude -w\` creates
  herdr    ~/.herdr/worktrees/<repo>/…
  codex    $CODEX_HOME/worktrees/<id>/<repo> (default: ~/.codex/worktrees)
  orca     ~/orca/workspaces/<repo>/<workspace> (fixed; Orca's workspace
           location setting is not read — use --local elsewhere)

  ghq is optional: roots fall back to $GHQ_ROOT, then ~/ghq. All discovered
  worktrees are also peeked for .claude/worktrees. A repository somewhere else
  entirely, say ~/dev/project, is not searched globally; use --local there.

WHY --init
  A child process cannot change its parent shell's directory, so \`npx ${PKG}\`
  alone can only *print* where to go. \`--init\` emits a shell function that
  captures that path and runs \`cd\` inside your shell. Without it, ${PKG} falls
  back to showing a copyable \`cd "…"\` command.

OUTPUT
  Default mode prints the fzf UI on the terminal and a box with the cd command
  to stderr, then waits for one key:
    c / C        copy 'cd "<path>"' to clipboard
    any other    exit silently
    Ctrl-C       exit 130

  --json mode prints 1 line of JSON to stdout:
    {"schemaVersion":1,"path":"…","branch":"…","commit":"…","isMain":false,"source":"gwq","matches":1}
  with --list:
    {"schemaVersion":1,"count":2,"worktrees":[{"path":"…","branch":"…","commit":"…","isMain":false,"source":"claude"}]}

  On error in --json mode, stdout is empty and stderr gets:
    {"schemaVersion":1,"error":{"code":"E_NO_MATCH","message":"…"},"exitCode":2}

EXIT CODES
  0    success
  1    validation / generic failure (E_VALIDATION, E_GWQ)
  2    no worktree matched (E_NO_MATCH)
  3    non-interactive and the query was ambiguous or absent (E_AMBIGUOUS)
  127  git, gwq or fzf not installed (E_DEPS)
  130  interrupted — Esc or Ctrl-C in fzf (E_INTERRUPTED)
`;

// ── arg parsing ──────────────────────────────────────────────────────────────

// Detect --json early so even parseArgs / uncaughtException failures can
// produce a schema-compliant JSON error on stderr.
const rawJson = process.argv.slice(2).includes('--json');

function emitEarlyError(message, code = 'E_VALIDATION', exitCode = 1) {
  if (rawJson) {
    process.stderr.write(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      error: { code, message },
      exitCode,
    }) + '\n');
  } else {
    process.stderr.write(`${PKG}: ${message}\n`);
    process.stderr.write(`run \`${PKG} --help\` for usage.\n`);
  }
  process.exit(exitCode);
}

let values, positionals;
try {
  ({ values, positionals } = parseArgs({
    options: {
      init: { type: 'string' },
      cmd: { type: 'string' },
      query: { type: 'string' },
      local: { type: 'boolean' },
      'no-main': { type: 'boolean' },
      source: { type: 'string' },
      list: { type: 'boolean' },
      json: { type: 'boolean' },
      quiet: { type: 'boolean' },
      'no-color': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' },
    },
    allowPositionals: true,
  }));
} catch (err) {
  emitEarlyError(err.message);
}

if (values.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${PKG} ${VERSION}\n`);
  process.exit(0);
}

// ── color helpers ────────────────────────────────────────────────────────────

const noColorEnv =
  process.env.NO_COLOR != null && process.env.NO_COLOR !== '';
const useColor =
  !noColorEnv && !values['no-color'] && process.stderr.isTTY;
const ansi = (code) =>
  useColor ? (s) => `\x1b[${code}m${s}\x1b[0m` : (s) => String(s);
const dim = ansi(2);
const cyan = ansi(36);
const green = ansi(32);
const red = ansi(31);
const bold = ansi(1);

// ── output helpers ───────────────────────────────────────────────────────────

const isJson = !!values.json;
const isQuiet = !!values.quiet;

const stderr = process.stderr;

// ── error reporting ──────────────────────────────────────────────────────────

const EXIT = {
  E_VALIDATION: 1,
  E_GWQ: 1,
  E_FZF: 1,
  E_NO_MATCH: 2,
  E_AMBIGUOUS: 3,
  E_DEPS: 127,
  E_INTERRUPTED: 130,
};

function die(code, message) {
  const exitCode = EXIT[code] ?? 1;
  if (isJson) {
    stderr.write(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      error: { code, message },
      exitCode,
    }) + '\n');
  } else if (code !== 'E_INTERRUPTED') {
    // Cancelling the picker is the single most common way this program ends.
    // It is not an error worth a red line above the user's next prompt.
    stderr.write(`${red(`${PKG}:`)} ${message}\n`);
  }
  process.exit(exitCode);
}

// ── shell integration (--init) ───────────────────────────────────────────────

const SHELLS = ['zsh', 'bash', 'fish'];

// Single-quote for POSIX shells: close, escape, reopen.
const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
// fish single-quotes only treat \ and ' as special.
const fishq = (s) => `'${String(s).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

// The emitted function resolves the binary in three steps, in this order:
//
//   1. `${PKG}` on PATH — a global install (`npm i -g ${PKG}`). Fastest, and
//      the only one that picks up upgrades.
//   2. the absolute path of the script that generated this snippet. Covers
//      `eval "$(npx -y ${PKG} --init zsh)"` for as long as that file survives.
//   3. `npx -y ${PKG}@<version>` — always correct, ~1s per call.
//
// Step 2 matters because npx caches under ~/.npm/_npx/<hash>/ and npm may
// garbage-collect it; step 3 is what keeps the shell working when it does.
// The lookup is PATH-only (`whence -p` / `type -P` / `command -s`) — the
// function usually shares its name with the binary, so a function-aware
// lookup would find the function and recurse forever.
function shellInit(shell, fnName) {
  const desc = 'Pick a git worktree with fzf and cd into it';
  const v = `${PKG}@${VERSION}`;
  const slug = fnName.replaceAll(/[^A-Za-z0-9_]/g, '_');

  if (shell === 'zsh') {
    return `# ${PKG} ${VERSION} — zsh integration
# Add to ~/.zshrc:  eval "$(command ${PKG} --init zsh)"

__${slug}_fallback=${shq(SELF)}

__${slug}_exec() {
  local __bin
  __bin=$(whence -p ${PKG} 2>/dev/null)
  if [[ -n $__bin ]]; then
    "$__bin" "$@"
  elif [[ -x $__${slug}_fallback ]]; then
    "$__${slug}_fallback" "$@"
  else
    npx -y ${shq(v)} "$@"
  fi
}

# ${desc}.
${fnName}() {
  emulate -L zsh
  # These print to stdout for the caller — help text, a list, JSON — and one of
  # them, --json, would collide with the --quiet added below. Capturing that and
  # handing it to cd produced "file name too long" on --help. Pass them through.
  local __a
  for __a in "$@"; do
    case $__a in
      -h|--help|-V|--version|--init|--init=*|--list|--json)
        __${slug}_exec "$@"
        return $?
        ;;
    esac
  done
  local __dir
  __dir=$(__${slug}_exec --quiet "$@") || return $?
  [[ -n $__dir ]] || return 0
  builtin cd -- "$__dir"
}
`;
  }

  if (shell === 'bash') {
    return `# ${PKG} ${VERSION} — bash integration
# Add to ~/.bashrc:  eval "$(command ${PKG} --init bash)"

__${slug}_fallback=${shq(SELF)}

__${slug}_exec() {
  local __bin
  __bin=$(type -P ${PKG} 2>/dev/null)
  if [ -n "$__bin" ]; then
    "$__bin" "$@"
  elif [ -x "$__${slug}_fallback" ]; then
    "$__${slug}_fallback" "$@"
  else
    npx -y ${shq(v)} "$@"
  fi
}

# ${desc}.
${fnName}() {
  # These print to stdout for the caller — help text, a list, JSON — and one of
  # them, --json, would collide with the --quiet added below. Capturing that and
  # handing it to cd produced "file name too long" on --help. Pass them through.
  local __a
  for __a in "$@"; do
    case "$__a" in
      -h|--help|-V|--version|--init|--init=*|--list|--json)
        __${slug}_exec "$@"
        return $?
        ;;
    esac
  done
  local __dir
  __dir=$(__${slug}_exec --quiet "$@") || return $?
  [ -n "$__dir" ] || return 0
  cd -- "$__dir"
}
`;
  }

  if (shell === 'fish') {
    return `# ${PKG} ${VERSION} — fish integration
# Add to ~/.config/fish/config.fish:  command ${PKG} --init fish | source

set -g __${slug}_fallback ${fishq(SELF)}

function __${slug}_exec
    set -l __bin (command -s ${PKG})
    if test -n "$__bin"
        $__bin $argv
    else if test -x "$__${slug}_fallback"
        $__${slug}_fallback $argv
    else
        npx -y ${fishq(v)} $argv
    end
end

function ${fnName} --description ${fishq(desc)}
    # Help text, a list or JSON goes to the caller, not to cd. --json would also
    # collide with the --quiet added below.
    for __a in $argv
        switch $__a
            case -h --help -V --version --init '--init=*' --list --json
                __${slug}_exec $argv
                return $status
        end
    end
    set -l __dir (__${slug}_exec --quiet $argv)
    # \`set\` reports the command substitution's status, but not every fish
    # release agrees on that. Capturing it keeps a failed pick from cd'ing,
    # and the empty-string guard below is correct either way.
    set -l __st $status
    if test $__st -ne 0
        return $__st
    end
    if test -z "$__dir"
        return 0
    end
    cd -- $__dir
end
`;
  }

  return null;
}

if (values.init != null) {
  const shell = values.init;
  if (!SHELLS.includes(shell)) {
    emitEarlyError(`--init expects one of ${SHELLS.join(' | ')}, got '${shell}'`);
  }
  const fnName = values.cmd ?? PKG;
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(fnName)) {
    emitEarlyError(`--cmd must be a valid shell function name, got '${fnName}'`);
  }
  process.stdout.write(shellInit(shell, fnName));
  process.exit(0);
}

// ── argument validation ──────────────────────────────────────────────────────

if (values.json && values.quiet) {
  die('E_VALIDATION', '--json and --quiet are mutually exclusive');
}
if (values.cmd != null) {
  die('E_VALIDATION', '--cmd is only meaningful together with --init');
}

// A worktree's source is the tool whose convention put it where it is. `other`
// is only reachable through --local: global discovery walks known source roots.
const SOURCES = ['gwq', 'claude', 'herdr', 'codex', 'orca', 'other'];
const SOURCE_LIST = `${SOURCES.join(' | ')} | all`;

// null means every source, which is the default.
let selectedSources = null;
if (values.source != null) {
  const requested = values.source.split(',').map((v) => v.trim()).filter(Boolean);
  const bad = requested.filter((v) => v !== 'all' && !SOURCES.includes(v));
  if (requested.length === 0 || bad.length) {
    die('E_VALIDATION', bad.length
      ? `--source: unknown ${bad.length > 1 ? 'sources' : 'source'} ${bad.join(', ')}. Valid: ${SOURCE_LIST}`
      : `--source expects a comma-separated list of ${SOURCE_LIST}`);
  }
  if (!requested.includes('all')) selectedSources = new Set(requested);
}
if (positionals.length > 1) {
  die('E_VALIDATION', `unexpected extra arguments: ${positionals.slice(1).join(' ')}`);
}
if (values.query != null && positionals.length > 0 && values.query !== positionals[0]) {
  die('E_VALIDATION', `--query (${values.query}) conflicts with positional (${positionals[0]})`);
}

const query = values.query ?? positionals[0] ?? '';

// ── interactivity ────────────────────────────────────────────────────────────

const stdinTTY = !!process.stdin.isTTY;
const stderrTTY = !!process.stderr.isTTY;
// fzf draws its UI on /dev/tty, so a piped stdout (which is the normal case —
// the shell function captures it) does not stop it. What does stop it is
// having no terminal at all, and --json, whose contract is one line and no UI.
const anyTTY = stdinTTY || stderrTTY || !!process.stdout.isTTY;
const isNonInteractive = isJson || !anyTTY;

// ── tool checks ──────────────────────────────────────────────────────────────

function commandExists(cmd) {
  const r = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return !(r.error && r.error.code === 'ENOENT');
}

const INSTALL = {
  // git is not called directly, but gwq shells out to it — and without git
  // `gwq list -g --json` exits 0 printing "No worktrees found", which this tool
  // would faithfully report as an empty list. Checking for git here is the
  // difference between "install git" and telling someone with 44 worktrees
  // that they have none.
  git: { brew: 'git', url: 'https://git-scm.com/downloads' },
  gwq: { brew: 'd-kuro/tap/gwq', url: 'https://github.com/d-kuro/gwq#installation' },
  fzf: { brew: 'fzf', url: 'https://github.com/junegunn/fzf#installation' },
};

function brewAvailable() {
  return spawnSync('brew', ['--version'], { stdio: 'ignore' }).status === 0;
}

async function ensureTool(cmd) {
  if (commandExists(cmd)) return;
  const { brew, url } = INSTALL[cmd];
  if (isNonInteractive || !stdinTTY || !stderrTTY) {
    die('E_DEPS', `'${cmd}' not found in PATH. Install it with \`brew install ${brew}\` — ${url}`);
  }
  const ok = await confirmYesNo(`'${cmd}' not found. Install via 'brew install ${brew}'?`);
  if (!ok) die('E_DEPS', `Aborted. See ${url}`);
  if (!brewAvailable()) {
    die('E_DEPS', `Homebrew unavailable. See ${url}`);
  }
  const r = spawnSync('brew', ['install', brew], { stdio: ['inherit', 2, 'inherit'] });
  if (r.status !== 0) die('E_DEPS', `brew install ${brew} failed`);
}

// ── raw-mode keypress (no dependency on a prompt library) ────────────────────

let rawModeEngaged = false;
function disengageRawMode() {
  if (rawModeEngaged && process.stdin.isTTY) {
    try { process.stdin.setRawMode(false); } catch { /* ignore */ }
  }
  rawModeEngaged = false;
}
function restoreCursor() {
  if (process.stderr.isTTY) {
    try { process.stderr.write('\x1b[?25h'); } catch { /* ignore */ }
  }
}

process.on('exit', () => { disengageRawMode(); restoreCursor(); });
for (const sig of ['SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { disengageRawMode(); restoreCursor(); process.exit(130); });
}
process.on('uncaughtException', (err) => {
  disengageRawMode(); restoreCursor();
  if (rawJson) {
    stderr.write(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      error: { code: 'E_VALIDATION', message: String(err?.message ?? err) },
      exitCode: 1,
    }) + '\n');
  } else {
    stderr.write(`${red(`${PKG}:`)} ${err?.stack ?? err}\n`);
  }
  process.exit(1);
});

async function waitForKey() {
  process.stdin.removeAllListeners('data');
  process.stdin.removeAllListeners('keypress');
  try {
    process.stdin.setRawMode(true);
    rawModeEngaged = true;
  } catch { /* setRawMode throws on non-TTY; let the keypress fall through */ }
  process.stdin.resume();
  try {
    return await new Promise((resolve) => {
      const handler = (buf) => {
        process.stdin.removeListener('data', handler);
        resolve(buf);
      };
      process.stdin.on('data', handler);
    });
  } finally {
    disengageRawMode();
    process.stdin.pause();
  }
}

async function confirmYesNo(question) {
  stderr.write(`${question} ${dim('[Y/n]')} `);
  const buf = await waitForKey();
  stderr.write('\n');
  if (buf.includes(0x03)) process.exit(130);
  const c = buf[0];
  return c === 0x0d || c === 0x0a || c === 0x79 || c === 0x59; // Enter, y, Y
}

// ── candidate collection ─────────────────────────────────────────────────────

// `gwq list --json` prints a JSON array — but only when it has something to
// report. With no worktrees it falls back to a plain-text line, which is why
// the original zsh function piped both gwq and jq through `2>/dev/null`. Parse
// defensively rather than reproducing that shrug: a genuine gwq failure should
// still be distinguishable from an empty list.
// `gwq list -g` takes 7.6 seconds on 44 worktrees — it walks the base directory
// and shells out to git for every entry it finds, including project files and
// nested submodules. `ghq list -p` costs 0.1s, which is why gwqcd felt broken
// next to ghqcd.
//
// gwq's own rule for -g is "all worktrees in the configured base directory", so
// that rule is what gets implemented here: ask gwq for the base directory, walk
// it, and stop descending the moment a worktree is found. Metadata comes from
// git, and only for the entries that actually need it.
//
// Measured on the same 44 in August 2026: 12ms to walk, 231ms to resolve every
// branch and sha, 272ms worst case against 7600ms.
//
// Re-measured 2026-09-09 with three roots and 128 worktrees: discovery 102ms,
// a jump about 180ms, `gwq list -g --json` 43.7s. See CLAUDE.md I7c.
//
// The one entry this drops that gwq reported is a submodule checkout nested
// inside a worktree — its own repository, not a worktree anyone wants to cd to.

// Async because `ghq root` runs alongside it: these two subprocesses are the
// only slow part of discovery, and overlapping them makes the added wall-clock
// the slower of the two rather than their sum.
function capture(cmd, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    // Collect Buffers and decode once. `out += d` decodes every chunk on its
    // own, so a multi-byte character split across a chunk boundary is
    // destroyed — a branch named in Japanese is not a hypothetical here.
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(
      code === 0 ? Buffer.concat(chunks).toString('utf8') : null));
  });
}

// gwq stores the tilde literally; it expands it, so we must too.
function expandTilde(v) {
  if (!v) return '';
  if (v === '~') return homedir();
  if (v.startsWith('~/')) return joinPath(homedir(), v.slice(2));
  return v;
}

async function gwqBasedir() {
  const out = await capture('gwq', ['config', 'get', 'worktree.basedir']);
  if (out == null) return '';
  return expandTilde(out.trim().split('\n')[0]?.trim() ?? '');
}

// ghq is asked rather than reimplemented: it supports several roots and reads
// them from three places. The fallbacks keep the claude source working when ghq
// is not installed at all, and ~/ghq is ghq's own documented default rather
// than a guess of ours.
//
// `root --all` is load-bearing. Plain `ghq root` prints only the *primary*
// root, so with two `ghq.root` entries configured every agent worktree under
// the second one was silently invisible — the exact failure class I1b exists to
// prevent. An ghq too old for the flag exits non-zero, `capture` returns null,
// and the fallbacks below take over.
//
// ghq is deliberately NOT in `ensureTool`. I1b requires git because without it
// gwq reports zero worktrees to someone who has 44 — a wrong answer delivered
// silently. Missing ghq is not that: it means there is no ghq tree to search,
// so this source is empty and every other source returns what it always did.
async function ghqRoots() {
  const out = await capture('ghq', ['root', '--all']);
  if (out != null && out.trim()) {
    return out.trim().split('\n').map((l) => expandTilde(l.trim())).filter(Boolean);
  }
  const env = process.env.GHQ_ROOT;
  if (env) return env.split(':').map((q) => expandTilde(q.trim())).filter(Boolean);
  return [joinPath(homedir(), 'ghq')];
}

// herdr exposes no setting for this directory, so the convention is the
// contract. If it ever grows one, this becomes a one-line change.
function herdrRoot() {
  return joinPath(homedir(), '.herdr', 'worktrees');
}

function codexRoot() {
  return joinPath(expandTilde(process.env.CODEX_HOME || joinPath(homedir(), '.codex')), 'worktrees');
}

// Orca's default workspace directory. Like herdr, the convention is the contract.
function orcaRoot() {
  return joinPath(homedir(), 'orca', 'workspaces');
}

// Prune at the worktree. Descending into one means walking node_modules and
// vendor trees, which is where gwq's own 43 seconds go.
//
// `claude -w` puts its worktree *inside* the repository, at
// .claude/worktrees/<slug> — precisely the place this walk refuses to enter. So
// at the moment of pruning, and only then, peek at that one directory. One
// readdir per repository, no descent, 9ms for the whole of a 44-repository ghq
// root.
//
// `emitAs` is the source to label the pruned directory with, or null to peek
// without emitting it. Null is what keeps main clones out of the results: the
// ghq root is walked to find what is *inside* its repositories, and a main
// clone is `ghqcd`'s job, not this tool's.
function walkWorktrees(dir, { emitAs, peekOnly = [], depth = 0, out = [] }) {
  if (depth > 8) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // unreadable or vanished mid-walk
  }
  const dotGit = entries.find((e) => e.name === '.git');
  if (dotGit) {
    // `emitAs` alone is not enough. If `worktree.basedir` is an *ancestor* of
    // an ghq root — or the same directory — this walk reaches the main clones
    // too, and would emit all 44 of them as gwq worktrees. `peekOnly` carries
    // the roots whose repositories are to be looked inside but never listed,
    // which is what holds I7c's "the main clone does not appear". Reordering
    // the roots cannot fix it: an emitAs-null root records nothing, so it can
    // never win the first-writer race.
    //
    // The test has to be "is this a main clone", not "is this under an ghq
    // root" — a `worktree.basedir` configured *inside* the ghq root puts real
    // gwq worktrees under it, and suppressing those is the exact loss I7c
    // warns about.
    //
    // `.git` being a directory looks like the cheap discriminator and is not
    // one. A `.git` symlinked to a git directory is neither (a Dirent is
    // lstat), and `git init --separate-git-dir` puts a plain regular file in a
    // *main* clone — no symlink involved, which is what dotfile managers
    // produce. Both leaked the clone, and the payload then contradicted itself:
    // `isMain: true` from rev-parse beside a Dirent that said otherwise.
    //
    // So under a peek-only root — a handful of directories, never the hot path
    // — decide with git's own invariant instead. Only a linked worktree names a
    // path inside `<repo>/.git/worktrees/`, which is the same test
    // metaFromRevParse applies to `rev-parse --git-dir`, so the two can no
    // longer disagree.
    // `emitAs` first, and short-circuit before `isLinkedWorktree`: the only
    // peek-only root on an ordinary machine is the ghq root, whose walk has
    // emitAs null, so computing `suppress` eagerly read 44 `.git` files and
    // discarded every one of them. Now the read happens only in the overlap
    // configuration that needs it.
    if (emitAs && !(isUnder(dir, peekOnly) && !isLinkedWorktree(dir))) {
      out.push({ path: dir, source: emitAs });
    }
    collectClaudeWorktrees(dir, out);
    return out;
  }
  // A bare repository — `ghq get --bare` makes them — has no `.git` at all, so
  // the walk would descend its object store to the depth guard: measured at
  // +40ms for one repo with a full 256-directory loose fanout. It can hold no
  // worktree of its own, so stop here. The cost is three name lookups on
  // entries already in hand.
  if (looksBare(entries)) return out;

  for (const e of entries) {
    if (e.isDirectory() && !e.isSymbolicLink()) {
      walkWorktrees(joinPath(dir, e.name), { emitAs, peekOnly, depth: depth + 1, out });
    }
  }
  return out;
}

function looksBare(entries) {
  let head = false;
  let objects = false;
  let refs = false;
  for (const e of entries) {
    if (e.name === 'HEAD' && e.isFile()) head = true;
    else if (e.name === 'objects' && e.isDirectory()) objects = true;
    else if (e.name === 'refs' && e.isDirectory()) refs = true;
  }
  return head && objects && refs;
}

function isUnder(path, prefixes) {
  return prefixes.some((p) => path === p || path.startsWith(p + sep));
}

// Only a linked worktree's `.git` names a path inside `<repo>/.git/worktrees/`.
// A directory, or a symlink to one, throws EISDIR and reads as a main clone —
// which is what it is.
function isLinkedWorktree(dir) {
  let text;
  try {
    text = readFileSync(joinPath(dir, '.git'), 'utf8');
  } catch {
    return false;
  }
  return /[/\\]\.git[/\\]worktrees[/\\]/.test(text);
}

// .claude/worktrees can hold anything the agent left behind, so only a
// directory with a `.git` of its own counts. Recurses because an agent can
// start an agent, under the same depth guard as the walk.
// `generation` counts agent-inside-agent nesting and is deliberately NOT the
// walk's directory depth. Sharing one counter meant the budget for agent
// generations was whatever the walk had left over, so the same ten-deep chain
// truncated at six under the ghq root and at five inside a gwq worktree —
// silently, and for a reason that has nothing to do with agents.
const MAX_AGENT_GENERATIONS = 8;

function collectClaudeWorktrees(repo, out, generation = 0) {
  if (generation >= MAX_AGENT_GENERATIONS) return;
  const base = joinPath(repo, '.claude', 'worktrees');
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return; // the common case by far: this repository has no agent worktrees
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const wt = joinPath(base, e.name);
    if (!existsSync(joinPath(wt, '.git'))) continue;
    out.push({ path: wt, source: 'claude' });
    collectClaudeWorktrees(wt, out, generation + 1);
  }
}

// One git call per worktree yields all three fields at once. `--git-dir` is the
// is-main test: a linked worktree reports <repo>/.git/worktrees/<name>.
function metaFromRevParse(lines) {
  const [commit = '', branch = '', gitDir = ''] = lines;
  return {
    branch: branch === 'HEAD' ? '' : branch, // detached
    commit,
    isMain: !/[/\\]\.git[/\\]worktrees[/\\]/.test(gitDir),
  };
}

function revParse(path) {
  return new Promise((resolve) => {
    let child;
    try {
      // Order matters: --abbrev-ref applies to every rev that follows it, so
      // asking for the sha first is the only way to get both the sha and the
      // branch. Reversed, `commit` comes back holding the branch name.
      child = spawn('git', ['-C', path, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD', '--git-dir'],
        { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const chunks = []; // decode once; see capture() for why
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(
      code === 0 ? Buffer.concat(chunks).toString('utf8').trim().split('\n') : null));
  });
}

async function resolveMeta(paths, into) {
  const todo = paths.filter((p) => !into.has(p));
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(16, todo.length) }, async () => {
    while (i < todo.length) {
      const p = todo[i++];
      const lines = await revParse(p);
      into.set(p, lines
        ? { path: p, ...metaFromRevParse(lines) }
        : { path: p, branch: '', commit: '', isMain: false });
    }
  }));
  return into;
}

// git is the authority for a single repository, and it is instant.
function localWorktrees() {
  const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return []; // outside a repository is a normal miss
  const out = [];
  let path = '';
  let commit = '';
  for (const line of (r.stdout ?? '').split('\n')) {
    if (line.startsWith('worktree ')) { path = line.slice(9); commit = ''; }
    else if (line.startsWith('HEAD ')) commit = line.slice(5);
    else if (line.startsWith('branch ')) {
      out.push({ path, branch: line.slice(7).replace(/^refs\/heads\//, ''), commit, isMain: out.length === 0 });
    } else if (line === 'detached' && path) {
      out.push({ path, branch: '', commit, isMain: out.length === 0 });
    }
  }
  return out;
}

// The last-resort path, reached only when the gwq base directory could not be
// walked: gwq would not name it, or it is gone. 43 seconds on this machine, so
// nothing else may route here — an empty but walkable basedir is a truthful
// empty gwq source. Slow but correct, and it keeps exotic configurations
// working.
function gwqListJson(args) {
  const r = spawnSync('gwq', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) die('E_GWQ', `could not run gwq: ${r.error.message}`);
  const out = (r.stdout ?? '').trim();
  if (r.status !== 0) {
    die('E_GWQ', `\`gwq ${args.join(' ')}\` failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  }
  // With nothing to report gwq abandons --json and prints prose.
  if (!out || !out.startsWith('[')) return [];
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch (err) {
    die('E_GWQ', `could not parse \`gwq ${args.join(' ')}\` output: ${err.message}`);
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((w) => w && typeof w.path === 'string' && w.path)
    .map((w) => ({
      path: w.path,
      branch: typeof w.branch === 'string' ? w.branch : '',
      commit: typeof w.commit_hash === 'string' ? w.commit_hash : '',
      isMain: !!w.is_main,
    }));
}

// Returns { paths, sources, meta }. `sources` maps a path to the tool whose
// convention put it there, or null when it is not known yet (--local learns it
// lazily, in labelLocal). `meta` may start empty: filling it costs a git call
// per worktree, so callers ask for only what they print.
async function discoverWorktrees() {
  if (values.local) {
    const list = localWorktrees();
    return {
      paths: list.map((w) => w.path),
      sources: new Map(list.map((w) => [w.path, null])),
      meta: new Map(list.map((w) => [w.path, w])),
    };
  }

  const found = new Map(); // path -> source, first writer wins
  const meta = new Map();

  // The two subprocess lookups are the only slow part of discovery, so they
  // overlap: the added wall-clock is the slower of the two, not their sum.
  const [basedir, ghq] = await Promise.all([gwqBasedir(), ghqRoots()]);

  const roots = usableRoots([
    { dir: basedir, emitAs: 'gwq' },
    // emitAs null: walked for the `.claude/worktrees` inside its repositories,
    // never for the repositories themselves.
    ...ghq.map((dir) => ({ dir, emitAs: null })),
    { dir: herdrRoot(), emitAs: 'herdr' },
    { dir: codexRoot(), emitAs: 'codex' },
    { dir: orcaRoot(), emitAs: 'orca' },
  ]);
  const peekOnly = roots.filter((r) => !r.emitAs).map((r) => r.dir);
  const canonical = roots.filter((r) => r.emitAs === 'codex' || r.emitAs === 'orca');
  // Orca stages spare worktrees here before they become a workspace.
  const preparing = roots.filter((r) => r.emitAs === 'orca').map((r) => joinPath(r.dir, '.orca-preparing'));

  for (const root of roots) {
    for (const e of walkWorktrees(root.dir, { emitAs: root.emitAs, peekOnly })) {
      if (isUnder(e.path, preparing)) continue;
      // A broad gwq basedir can reach the Codex or Orca root first. Label by
      // the canonical prefix while keeping nested Claude agents distinct.
      const source = e.source === 'claude' ? 'claude'
        : canonical.find((r) => isUnder(e.path, [r.dir]))?.emitAs ?? e.source;
      if (!found.has(e.path)) found.set(e.path, source);
    }
  }

  // The fallback is reached when the gwq base directory could not be walked at
  // all — gwq would not name it, or it is gone. An empty but walkable basedir
  // is a truthful empty gwq source and must NOT drag the 43-second path in.
  //
  // It *supplements* rather than replaces: an earlier cut returned only the
  // fallback's entries, so a machine whose basedir had vanished lost nothing
  // visibly while a herdr worktree kept the list non-empty and suppressed the
  // fallback entirely. Both halves of that were silent wrong answers.
  if (!roots.some((r) => r.emitAs === 'gwq')) {
    const cls = await sourceRoots(basedir);
    for (const w of gwqListJson(['list', '-g', '--json'])) {
      if (found.has(w.path)) continue;
      // `gwq list -g` walks the basedir, so a `claude -w` worktree living
      // inside a gwq worktree is in its output too. Labelling the lot `gwq`
      // contradicted `--help`'s promise that `--source gwq` hides agent
      // worktrees.
      //
      // `gwq` is the right default here rather than `other`: these came out of
      // `gwq list -g`, so gwq is where they live even when it would not tell us
      // the directory. Only the labels a path can prove on its own — the
      // `.claude/worktrees` segment, or sitting under the herdr root — override
      // it.
      const src = classifySource(w.path, cls);
      found.set(w.path, src === 'other' ? 'gwq' : src);
      meta.set(w.path, w);
    }
  }

  return { paths: [...found.keys()], sources: found, meta };
}

// Each root is resolved through realpath so every path built from it is spelled
// one way, and roots that do not exist are dropped. Overlap between roots is
// handled where it actually shows up — by the first-writer-wins map above —
// rather than by dropping a root nested inside another, which would drop a
// worktree.basedir configured under the ghq root and lose every gwq worktree.
function usableRoots(specs) {
  const out = [];
  const seen = new Set();
  for (const { dir, emitAs } of specs) {
    if (!dir) continue;
    let real;
    try {
      real = realpathSync(dir);
      // `realpath` succeeding is not the same as the directory being walkable,
      // and I7d's fallback turns on exactly that distinction. A
      // `worktree.basedir` typo'd onto a regular file realpaths fine and then
      // throws ENOTDIR from readdir; `chmod 000` throws EACCES. Either one used
      // to count as a usable gwq root, suppress the fallback, and lose every
      // gwq worktree silently — the same shape as the ENOENT case, by a
      // different errno. So prove it can be read.
      readdirSync(real);
    } catch {
      continue; // absent, not a directory, or unreadable: not a root
    }
    // Dedup on the pair, not on the directory. `GHQ_ROOT=~/ghq:~/ghq` walks the
    // same tree twice for nothing; but a basedir that *equals* an ghq root is
    // two different roots at one path — one emits, one only contributes its
    // peek-only prefix — and collapsing those would lose whichever came second.
    const key = `${emitAs ?? ''}\u0000${real}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ dir: real, emitAs });
  }
  return out;
}

// The prefixes a path can be recognised by, for the two callers that have only
// a path and no idea which walk produced it.
async function sourceRoots(basedir) {
  const dirs = basedir === undefined ? await gwqBasedir() : basedir;
  const roots = [];
  for (const [dir, source] of [[codexRoot(), 'codex'], [orcaRoot(), 'orca'], [dirs, 'gwq'], [herdrRoot(), 'herdr']]) {
    if (!dir) continue;
    try { roots.push([realpathSync(dir), source]); } catch { /* not a root */ }
  }
  return roots;
}

// git reports paths, not provenance, so a --local listing has to recognise the
// roots by shape. The .claude test and the herdr root are free; the gwq label
// is the one that costs a subprocess, which is why the caller gates this.
async function labelLocal(paths, into) {
  const roots = await sourceRoots(undefined);
  for (const p of paths) into.set(p, classifySource(p, roots));
}

// A `claude -w` worktree inside a gwq worktree is under the gwq base directory
// *and* has .claude/worktrees in its path, so the claude test has to come
// first: the innermost convention is the one that made the directory.
function classifySource(path, roots) {
  if (path.includes(`${sep}.claude${sep}worktrees${sep}`)) return 'claude';
  for (const [dir, source] of roots) {
    if (path === dir || path.startsWith(dir + sep)) return source;
  }
  return 'other';
}

// ── fzf ──────────────────────────────────────────────────────────────────────

const PREVIEW = `${shq(process.execPath)} ${shq(fileURLToPath(new URL('./picker.mjs', import.meta.url)))} {1}`;

// Interactive pick. fzf renders on /dev/tty and writes only the selection to
// stdout, so capturing stdout here does not disturb the UI.
function fzfPick(candidates, meta) {
  const rows = pickerRows(candidates, meta, { home: homedir(), color: useColor });
  const byKey = new Map(rows.map((row) => [row.key, row.path]));
  const terminalRows = process.stderr.rows || process.stdout.rows || process.stdin.rows || 24;
  const args = [
    '--height=70%',
    '--layout=reverse',
    '--border',
    '--ansi',
    '--delimiter=\t',
    '--with-nth=2..',
    '--tabstop=32',
    '--prompt=worktree> ',
    '--header=BRANCH / REVISION               LOCATION\nType to search branch/path | Enter open | Esc cancel | Ctrl-/ preview',
    '--bind=ctrl-/:toggle-preview',
    `--preview-window=down,6,wrap${terminalRows < 24 ? ',hidden' : ''}`,
    `--preview=${PREVIEW}`,
  ];
  if (!useColor) args.push('--color=bw');
  if (query) {
    // With a query, a single surviving candidate is unambiguous — take it
    // rather than making the user press Enter on a one-item list.
    args.push(`--query=${query}`, '--select-1', '--exit-0');
  }
  const r = spawnSync('fzf', args, {
    input: rows.map((row) => row.text).join('\n') + '\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  if (r.error) die('E_FZF', `could not run fzf: ${r.error.message}`);
  if (r.status === 130 || r.signal === 'SIGINT') die('E_INTERRUPTED', 'cancelled');
  if (r.status === 1) {
    die('E_NO_MATCH', query
      ? `no worktree matched '${query}'`
      : 'no worktree selected');
  }
  if (r.status !== 0) die('E_FZF', `fzf exited with status ${r.status}`);
  const sel = (r.stdout ?? '').trim();
  if (!sel) die('E_INTERRUPTED', 'cancelled');
  const path = byKey.get(sel.split('\t')[0]);
  if (path === undefined) die('E_FZF', 'fzf returned an unknown worktree selection');
  return path;
}

// Non-interactive scoring pass. `fzf --filter` prints ranked matches and never
// opens a UI, so the same fuzzy semantics apply with or without a terminal.
function fzfFilter(candidates, q) {
  const r = spawnSync('fzf', ['--filter', q], {
    input: candidates.join('\n') + '\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.error) die('E_FZF', `could not run fzf: ${r.error.message}`);
  return (r.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
}

// ── width / box ──────────────────────────────────────────────────────────────

// Rough East Asian Width: 全角 CJK + 全角ラテン + half-symbols treated as wide.
// Good enough for box layouts; bail to one-line fallback when uncertain.
function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp < 0x20) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115F) ||
    (cp >= 0x2E80 && cp <= 0x303E) ||
    (cp >= 0x3041 && cp <= 0x33FF) ||
    (cp >= 0x3400 && cp <= 0x4DBF) ||
    (cp >= 0x4E00 && cp <= 0x9FFF) ||
    (cp >= 0xA000 && cp <= 0xA4CF) ||
    (cp >= 0xAC00 && cp <= 0xD7A3) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFE30 && cp <= 0xFE4F) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||
    (cp >= 0x1F300 && cp <= 0x1FAFF)
  ) return 2;
  return 1;
}
function strWidth(s) {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

function renderBox(cdCommand) {
  const cols = process.stdout.columns || process.stderr.columns || 80;
  const inner = strWidth(cdCommand) + 4;
  if (inner + 2 > cols - 2) return `${dim('next:')} ${cyan(cdCommand)}`;
  const titleRaw = ' next ';
  const titleW = strWidth(titleRaw);
  const top = `╭─${titleRaw}${'─'.repeat(Math.max(0, inner - titleW - 1))}╮`;
  const empty = `│${' '.repeat(inner)}│`;
  const bot = `╰${'─'.repeat(inner)}╯`;
  const pad = ' '.repeat(Math.max(0, inner - strWidth(cdCommand) - 2));
  return [
    dim(top),
    dim(empty),
    dim('│  ') + cyan(cdCommand) + dim(pad + '│'),
    dim(empty),
    dim(bot),
  ].join('\n');
}

// ── clipboard ────────────────────────────────────────────────────────────────

function hasCmd(c) {
  return spawnSync(c, ['--version'], { stdio: 'ignore' }).error?.code !== 'ENOENT'
    || spawnSync('which', [c], { stdio: 'ignore' }).status === 0;
}
function clipboardCommand() {
  if (process.platform === 'darwin') return { bin: 'pbcopy', args: [] };
  if (process.env.WAYLAND_DISPLAY && hasCmd('wl-copy')) return { bin: 'wl-copy', args: [] };
  if (process.env.DISPLAY && hasCmd('xclip')) {
    return { bin: 'xclip', args: ['-selection', 'clipboard'] };
  }
  return null;
}
function copyToClipboard(text) {
  // OSC 52 for tmux / SSH — best-effort, doesn't error
  if (process.env.SSH_CONNECTION || process.env.TMUX) {
    try {
      stderr.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`);
    } catch { /* ignore */ }
  }
  const cmd = clipboardCommand();
  if (!cmd) {
    stderr.write(dim('clipboard tool not found, copy manually\n'));
    return false;
  }
  const r = spawnSync(cmd.bin, cmd.args, { input: text });
  if (r.status !== 0) {
    stderr.write(dim(`${cmd.bin} failed, copy manually\n`));
    return false;
  }
  return true;
}

// ── main flow ────────────────────────────────────────────────────────────────

async function main() {
  await ensureTool('git');
  await ensureTool('gwq');
  await ensureTool('fzf');

  const found = await discoverWorktrees();
  const byPath = found.meta;
  const sourceOf = found.sources;
  let paths = found.paths;

  // Global discovery knows the source by construction. --local gets its paths
  // from git, which has no notion of one, so the label is derived from the path
  // against the known roots — and only when something is going to read it,
  // because the gwq label costs a subprocess.
  if (values.local && (isJson || selectedSources)) await labelLocal(paths, sourceOf);

  if (selectedSources) {
    const before = paths.length;
    paths = paths.filter((p) => selectedSources.has(sourceOf.get(p) ?? 'other'));
    if (paths.length === 0 && before > 0) {
      die('E_NO_MATCH', `no worktree came from ${[...selectedSources].join(' or ')}`);
    }
  }

  // --no-main needs metadata before filtering. The interactive picker will
  // also resolve metadata, after filtering, to display and search branches.
  if (values['no-main']) {
    await resolveMeta(paths, byPath);
    paths = paths.filter((p) => !byPath.get(p)?.isMain);
  }

  if (paths.length === 0) {
    die('E_NO_MATCH', values.local
      ? 'this repository has no worktrees. Create one with `gwq add <branch>`.'
      : "no worktrees found under gwq's base directory, ~/.herdr/worktrees, the Codex worktree root, ~/orca/workspaces, or "
        + 'any .claude/worktrees below the ghq root. Create one with `gwq add <branch>`.');
  }

  // Noninteractive filtering retains path-only matching. The interactive
  // picker additionally searches actual branch labels.
  const shape = (p) => {
    const m = byPath.get(p) ?? { path: p, branch: '', commit: '', isMain: false };
    return {
      path: m.path,
      branch: m.branch,
      commit: m.commit,
      isMain: m.isMain,
      source: sourceOf.get(p) ?? 'other',
    };
  };

  // ── --list ────────────────────────────────────────────────────────────────
  if (values.list) {
    const shown = query ? fzfFilter(paths, query) : paths;
    if (shown.length === 0) die('E_NO_MATCH', `no worktree matched '${query}'`);
    if (isJson) {
      await resolveMeta(shown, byPath);
      process.stdout.write(JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        count: shown.length,
        worktrees: shown.map((p) => shape(p)),
      }) + '\n');
    } else {
      process.stdout.write(shown.join('\n') + '\n');
    }
    return;
  }

  // ── pick one ──────────────────────────────────────────────────────────────
  let selected;
  let matches;
  if (isNonInteractive) {
    if (!query) {
      die('E_AMBIGUOUS',
        'no terminal for the fzf UI. Pass a query to pick non-interactively, ' +
        'or use --list to see every candidate.');
    }
    const hits = fzfFilter(paths, query);
    if (hits.length === 0) die('E_NO_MATCH', `no worktree matched '${query}'`);
    // fzf --filter is score-ordered, so the head is the best match. `matches`
    // travels in the payload so a caller can notice the choice was not unique.
    selected = hits[0];
    matches = hits.length;
  } else {
    await resolveMeta(paths, byPath);
    selected = fzfPick(paths, byPath);
    matches = 1;
  }

  // --quiet needs no additional metadata here. Interactive rows already have it.
  if (!isQuiet) await resolveMeta([selected], byPath);
  const picked = byPath.get(selected) ?? { path: selected, branch: '', commit: '', isMain: false };

  // ── output ────────────────────────────────────────────────────────────────
  if (isJson) {
    process.stdout.write(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ...shape(selected),
      matches,
    }) + '\n');
    return;
  }
  if (isQuiet) {
    process.stdout.write(picked.path + '\n');
    return;
  }

  // Pretty mode is the `npx ${PKG}` path: no shell function is in play, so the
  // best we can do is hand over a cd command the user can paste or copy.
  const cdCommand = `cd "${picked.path}"`;
  stderr.write('\n');
  if (picked.branch) {
    stderr.write(`   ${dim('branch:')} ${cyan(picked.branch)}${picked.isMain ? dim('  (main worktree)') : ''}\n`);
  }
  stderr.write(renderBox(cdCommand) + '\n');
  stderr.write(
    `   ${dim('tip:')} ${dim(`eval "$(command ${PKG} --init zsh)"`)} ${dim('lets')} ` +
    `${bold(PKG)} ${dim('cd for you')}\n`,
  );

  if (!stdinTTY || !stderrTTY) return;
  stderr.write(`   ${dim('press')} ${bold('c')} ${dim('to copy')} ${dim('·')} ${dim('any other key to exit')}\n`);
  const buf = await waitForKey();
  if (buf.includes(0x03)) process.exit(130);
  if (buf[0] === 99 || buf[0] === 67) {
    if (copyToClipboard(cdCommand)) stderr.write(`   ${green('✓')} ${dim('copied')}\n`);
  }
}

main().catch((err) => {
  disengageRawMode();
  restoreCursor();
  if (isJson) {
    stderr.write(JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      error: { code: 'E_VALIDATION', message: String(err?.message ?? err) },
      exitCode: 1,
    }) + '\n');
  } else {
    stderr.write(`${red(`${PKG}:`)} ${err?.stack ?? err}\n`);
  }
  process.exit(1);
});
