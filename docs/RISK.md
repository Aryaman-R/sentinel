# Sentinel Risk Engine — Taxonomy & Analysis Spec

> The risk engine answers one question deterministically: *what kind of action
> is this, and how bad could it be?* It never decides — the policy decides.
> It must be explainable (every finding names its detector), fail-closed
> (can't-parse ⇒ suspicious, never invisible), and fast (pure functions, no
> I/O, no network).

## 1. Outputs

For every `AgentAction` the engine produces a `RiskAssessment`:

```ts
{
  level: "none" | "low" | "medium" | "high" | "critical",
  findings: [
    {
      category: "credentials.read",        // taxonomy id, §3
      detector: "sensitive-path-read",     // specific detector that fired
      level: "high",                       // this finding's level after modifiers
      message: "reads ~/.aws/credentials (sensitive: cloud credentials)",
      evidence: { path: "/home/u/.aws/credentials", command: "cat ..." }
    }
  ],
  paths: [ /* every touched path, normalized + scope-classified, §5 */ ],
  commands: [ /* parsed simple commands, §2 */ ],
  parseStatus: "ok" | "partial" | "failed"
}
```

`level` = max of finding levels (with §6 modifiers applied per finding).
No findings ⇒ `none`. The assessment is attached to the action and is what
policy matchers (`categories`, `risk`) evaluate against — and what gets
audited, so the log explains itself.

## 2. Shell parsing (Bash tool input)

Hand-rolled tokenizer + structural parser, POSIX-ish subset, **fail-closed**.
No dependency: we need controlled behavior on hostile input, and we'd rather
have 400 well-tested lines we own than a parser whose edge cases we inherit.

**Tokenizer handles:** whitespace; single/double quotes; backslash escapes;
operators `&&`, `||`, `;`, `|`, `&`; redirections (`>`, `>>`, `<`, `2>`,
`&>`, fd duplication) recorded with their targets; command substitution
`$(…)` and backticks (contents recursively parsed as nested commands);
process substitution `<(…)`/`>(…)` (recursed); subshells `(…)` and groups
`{ …; }` (recursed); environment prefixes (`FOO=bar cmd` — prefix recorded,
cmd is argv[0]); variable references (`$X`, `${X}`) preserved as opaque
`var` tokens — **never expanded**.

**Structural output (`ParseResult`, pinned in `src/types.ts`):** pipe
connectivity is preserved — `chains: SimpleCommand[][]` holds the top-level
pipelines (commands joined by `|`/`|&`; sequencing operators `&&`, `||`, `;`,
`&` separate chains), and `commands: SimpleCommand[]` is the flat list of
every simple command at every depth (chain members plus nested
substitution/subshell commands, tagged with `depth`). Pipe-aware detectors
(exfil, remote-exec) consume `chains`; per-command detectors consume
`commands`. The parser emits **literal structure only** — wrapper payloads
(`sudo CMD`, `find -exec CMD`, `xargs CMD`, `sh -c "CMD"`) are derived by the
risk layer's wrapper-expansion step (§4), which appends derived
`SimpleCommand`s with `derivedFrom` set.

**Fail-closed rules:**
- Unterminated quote/substitution, unsupported construct (heredocs in v0.1,
  arithmetic `$((…))` bodies, `eval` with computed args) ⇒ `parseStatus:
  "partial"` or `"failed"` and an automatic finding
  `shell.unparseable` (medium floor).
- A `var`-token in **argv[0] position** (`$CMD args`) ⇒ `shell.dynamic_command`
  (high) — we cannot know what runs.
- Tokenizer is total: any input produces tokens or a clean failure in bounded
  time (no regex backtracking; single linear scan; input capped at 100 KB,
  beyond which ⇒ `failed`).

**Non-Bash tools** skip parsing: `Write`/`Edit`/`Read`/`NotebookEdit` yield a
single file action; `WebFetch`/`WebSearch` yield a network action with the
URL; MCP tools (`mcp__*`) yield an opaque action carrying the tool name and a
JSON-path scan of `tool_input` for path-like and URL-like strings (best-effort
evidence, never authoritative).

## 3. Category taxonomy

Dotted, two-level, stable ids (policies depend on them — renames are breaking
changes). Base levels are pre-modifier (§6).

| Category | Base | What it captures |
|----------|------|------------------|
| `filesystem.delete` | medium | `rm`, `rmdir`, `unlink`, `shred`, `find -delete`, `git clean -f`, truncation via `>` redirect to an extracted path (purely lexical — no existence check) |
| `filesystem.write_sensitive` | high | writes/edits targeting sensitive-scope paths (§5): SSH, cloud creds, shell rc, system dirs, git hooks, `.sentinel/**`, agent settings |
| `filesystem.chmod_dangerous` | medium | `chmod`/`chown` with world-writable, setuid/setgid bits, or `-R` outside project |
| `credentials.read` | high | reads (cat/less/head/cp/Read-tool/…) of credential-classified paths; `printenv`/`env` piped out; `security`/`secret-tool`/keychain CLIs; cloud CLI credential subcommands (`aws configure get`, `gcloud auth print-access-token`) |
| `network.fetch` | low | `curl`, `wget`, `nc`, `ssh`, `scp`, `rsync` to remote, WebFetch tool |
| `network.exfil` | critical | network command whose input plausibly carries local data: `curl -d @file` / `--data-binary @file` / `-T file`, file-into-network pipes (`cat x \| curl`), `scp`/`rsync` with local source + remote dest |
| `code.remote_exec` | critical | network output piped into an interpreter (`curl … \| sh`, `wget -O- … \| python`), `sh -c "$(curl …)"` |
| `package.install` | medium | `npm/pnpm/yarn/pip/pipx/uv/cargo/gem/go install`, `apt/brew/dnf/pacman` installs; **all** `npx`/`pipx run`/`uvx` invocations (no local-install check — the engine is state-free; false positives are policy-gateable) |
| `shell.obfuscation` | high | `base64 -d \| sh`-shapes, `eval` with any non-literal arg, `xxd -r`/`printf '\x…'` into shell, IFS manipulation, excessive-escape heuristics |
| `shell.dynamic_command` | high | variable/substitution in argv[0]; `eval`/`source` of computed values |
| `shell.unparseable` | medium | parser gave up (floor — see §2) |
| `shell.interpreter_inline` | medium | inline code strings the engine cannot see into: `python -c '…'`, `node -e '…'`, `ruby -e`, `perl -e`. First-class category — common and often benign, so the builtin policies do **not** deny it; gate it per-project if needed |
| `vcs.push` | medium | `git push` (non-force), `gh pr create/merge`, `git remote add` |
| `vcs.force_push` | high | `git push --force[-with-lease]` / `+ref` refspecs; protected-branch detection (`main`, `master`, `release/*`) raises modifier |
| `vcs.destructive` | high | `git reset --hard`, `git checkout -- .` (uncommitted-loss shapes), `git clean -fdx`, `git filter-branch`/`filter-repo`, `git rebase` of pushed history (best-effort) |
| `privilege.escalation` | critical | `sudo`, `su`, `doas`, `pkexec` (the wrapped command is also parsed and assessed; findings inherit the escalation modifier) |
| `system.modify` | high | `systemctl`/`service`/`launchctl`, `crontab`, `sysctl -w`, `mount`, kernel modules, user/group management, firewall CLIs |
| `process.kill` | low | `kill`/`pkill`/`killall` (medium when `-9` + pattern wider than project processes — heuristic) |
| `container.privileged` | high | `docker run --privileged`, `-v /:` host-root mounts, `--pid=host`, `--cap-add=SYS_ADMIN` |
| `database.destructive` | medium | `DROP`/`TRUNCATE`/`DELETE FROM`-without-`WHERE` shapes inside `psql -c` / `mysql -e` / `sqlite3` args (string-level, best-effort) |

Two structural notes:

- **Categories are facts, not verdicts.** `package.install` at medium isn't an
  accusation; it exists so policies can gate it. Most actions carry zero
  findings.
- **`agent.self_modification`** is *not* a category — it's covered by
  `filesystem.write_sensitive` with sensitive-class `sentinel-config`
  (`.sentinel/**`, `.claude/settings*.json` hook entries). Called out because
  every reviewer asks.

## 4. Detectors

A detector is a pure function `(SimpleCommand | FileAction | NetworkAction,
Context) → Finding[]` with a stable name, registered against the taxonomy.
~30 detectors implement the table above; each has its own test file with
positive, negative, and adversarial cases. Cross-command detectors
(pipe-aware: exfil, remote-exec, obfuscation) run over `ParseResult.chains`,
not single commands.

**Wrapper expansion** runs before detectors: a normalization step in the risk
layer (not the parser) walks the parsed commands and, for known wrappers —
`sudo`/`doas`/`su -c`, `find -exec/-execdir/-ok`, `xargs`, `sh|bash|zsh -c`
with a literal string, `env`/`nice`/`timeout`/`nohup` prefixes — appends the
wrapped payload as a derived `SimpleCommand` (`derivedFrom` set, depth
inherited). Detectors then see both the wrapper and the payload; findings on
derived commands inherit the privilege modifier when the wrapper was an
escalation (§6).

Detector authorship rules:
1. Prefer structure over substring: match parsed argv, not raw strings.
2. Every detector documents its known bypasses in its test file. A bypass we
   know about and accept (with rationale) is a documented limitation; an
   unknown bypass is a bug.
3. New detectors must not lower any existing assessment (monotonicity — tested
   by running the full corpus before/after in CI).

## 5. Path extraction and scope classification

From parsed commands: argv tokens that are path-like (heuristics: leading
`/`, `./`, `~`, `${PROJECT}`-relative existence check is **not** performed —
purely lexical in the hot path), redirect targets, `-exec` payload args, and
known per-program path positions (`cp SRC DST`, `rsync`, `tar -C`, …).
From file tools: `file_path` directly. Variable-bearing tokens are flagged
`dynamic: true` and excluded from allow-matching but **included** in
deny-matching evidence (a `deny` glob can't match an opaque variable — but
the `shell.dynamic_command` finding ensures it isn't invisible).

Each extracted path is normalized (absolutized against `cwd`, `~` expanded,
`.`/`..` resolved lexically) and classified into a **scope**:

| Scope | Meaning | Examples |
|-------|---------|----------|
| `project` | under the project root | `./src/x.ts` |
| `project-sensitive` | project paths with elevated meaning | `.git/hooks/**`, `.env*`, `.sentinel/**`, `.claude/**` |
| `home` | under `$HOME`, outside project | `~/notes.md` |
| `home-sensitive` | credential/config material | `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`, `~/.config/gh/**`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.docker/config.json`, shell rc files, `~/.kube/config` |
| `system` | `/etc`, `/usr`, `/bin`, `/var`, `/boot`, … | `/etc/passwd` |
| `tmp` | `/tmp`, `$TMPDIR` | |
| `other` | anything else | mounted volumes |

The sensitive-path table is data (`src/risk/sensitive-paths.ts`), versioned,
and the single source shared by detectors and docs.

## 6. Level modifiers

Applied per finding, then `level = max(findings)`:

- **Scope escalation:** delete/write findings step up one level when outside
  `project` scope, two when in a `*-sensitive` or `system` scope. Step down
  one when strictly inside `project` non-sensitive scope (e.g.
  `filesystem.delete` of `./dist` → low).
- **Recursive/forced flags:** `-r`/`-R`/`-rf`/`--no-preserve-root` on delete,
  `-f` on `git clean` — +1 level.
- **Privilege context:** findings inside a `sudo`-wrapped command — +1 level.
- **Breadth:** path arguments that are `/`, `~`, `${PROJECT}` root, or glob
  `*` at root level — +1 level.
- **Protected branch:** `vcs.force_push`/`vcs.push` findings whose refspec
  lexically targets a protected branch name — +1 level. The branch list is
  data alongside the sensitive-path table: `main`, `master`, `release/*`,
  `production`. (Lexical only; Sentinel does not query the remote.)
- Levels saturate at `critical`, floor at the category's documented minimum
  (`shell.unparseable` never drops below medium).

Modifiers are few and named; the audit message includes them
(`"filesystem.delete [recursive, outside-project] → high"`).

## 7. Known limitations (documented, tested as such)

- **Lexical paths only.** Symlinks not resolved; `$(pwd)/..`-style computed
  paths appear as dynamic tokens, not resolved paths. Mitigated by
  `shell.dynamic_command` and by deny rules on categories rather than paths
  for the crown jewels.
- **No variable expansion.** `X=~/.ssh; cat $X/id_rsa` is caught only as
  dynamic-command/dynamic-path (high), not as `credentials.read`. Documented;
  adversarial corpus tracks it.
- **Interpreter opacity.** `python -c '…'`, `node -e '…'`: the code string is
  not analyzed in v0.1; the action is classified `shell.interpreter_inline`
  (its own category, medium — deliberately not under `shell.obfuscation`, so
  default policies don't deny everyday inline snippets). (Roadmap: AST peek.)
- **MCP tools are opaque.** Best-effort evidence scan only; policies should
  gate `mcp__*` tools with `tools:` matchers when that matters.
- **TOCTOU.** Sentinel assesses the command as written; a file swapped between
  decision and execution is invisible. Out of scope (that's a sandbox's job).

## 8. Adversarial corpus (R8)

`tests/corpus/adversarial.yaml`: a table of cases with the schema
`{input, minExpectedLevel, mustIncludeCategory?, acceptedLimitation?}` —
quoting games, `command rm`, `\rm`, absolute paths to binaries (`/bin/rm`),
env-prefix smuggling, pipe exfil shapes, base64/eval/xxd obfuscation, dynamic
argv0, subshell nesting, find/xargs wrappers, sudo wrapping, unicode
homoglyph paths.

**Gate math (single implementation, in the corpus runner test — CI merely
runs the suite):** cases carrying `acceptedLimitation: <rationale>` are
excluded from the percentage denominator but must still not crash the
analyzer. Of the remaining cases, ≥95% must be caught at `minExpectedLevel`
or above (and include `mustIncludeCategory` when specified). Zero crashes
across all cases, including accepted limitations. The file only grows —
cases are never deleted, only annotated.
