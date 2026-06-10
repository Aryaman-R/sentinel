# Claude Code Integration — Ground-Truth Contract

> Distilled from the official Claude Code hooks documentation
> (https://code.claude.com/docs/en/hooks.md, fetched 2026-06-10, v2.1.141+).
> This is the integration contract the `claude-code` adapter implements.
> If observed behavior disagrees with this document, update this document.

## 1. What Sentinel registers

`sentinel init` merges the following into `.claude/settings.json` (project scope,
committable) — and never touches hooks it didn't create:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "sentinel hook pre", "timeout": 10 }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "sentinel hook post", "timeout": 10 }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "sentinel hook session-start", "timeout": 10 }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "sentinel hook session-end", "timeout": 10 }
        ]
      }
    ]
  }
}
```

Notes:
- **Single-string `command` form is used deliberately.** Recent docs also
  describe an exec form (`command` + `args: []`), but the string form is the
  one every published Claude Code version understands. If `args` were silently
  ignored by an older version, hooks would run bare `sentinel` — which prints
  usage instead of a decision, and per §3 malformed output **silently allows**:
  total, invisible fail-open. The string contains no user input, so the usual
  shell-injection argument for exec form does not apply. Registration shape is
  re-verified against the pinned Claude Code version on every release
  (checklist in HANDOFF.md).
- **Silent-install detection:** because a never-firing hook is indistinguishable
  from a quiet session, `sentinel status` warns when hooks are registered but
  the audit log has never recorded a `session` event.
- `matcher: "*"` on tool events: Sentinel sees every tool; the policy decides
  what matters. Filtering at the matcher level would blind the audit log.
- Explicit `timeout: 10` (seconds) — far below the 600 s default; a hung
  Sentinel must not hang the agent.
- Identical hooks registered in multiple settings files are deduplicated by
  Claude Code (exact command-string identity), so project + user installs
  don't double-fire.
- `sentinel init --local` writes to `.claude/settings.local.json` instead
  (personal, gitignored). `--user` writes to `~/.claude/settings.json`.

## 2. Stdin payloads (exact field names)

Universal fields on every event:

```json
{
  "session_id": "string",
  "transcript_path": "string (absolute path)",
  "cwd": "string",
  "hook_event_name": "PreToolUse | PostToolUse | SessionStart | SessionEnd | ..."
}
```

**PreToolUse** adds:

```json
{
  "permission_mode": "default|plan|acceptEdits|auto|dontAsk|bypassPermissions",
  "tool_name": "Bash | Write | Edit | Read | WebFetch | mcp__<server>__<tool> | ...",
  "tool_input": { "command": "..." }
}
```

`tool_input` shape varies by tool: `Bash` → `{command, ...}`; `Write` →
`{file_path, content}`; `Edit` → `{file_path, old_string, new_string}`;
`Read` → `{file_path}`; `WebFetch` → `{url, ...}`. The adapter must treat
`tool_input` as untrusted, partially-known JSON.

**PostToolUse** adds `tool_name`, `tool_input`, `tool_use_id`, and the result
field. Current docs name it `tool_result`; older versions used
`tool_response`. **The adapter accepts both** (`tool_result ?? tool_response`).

**SessionStart** adds `source` (`startup|resume|clear|compact`) and `model`.
**SessionEnd** adds `end_reason` (`clear|resume|logout|...`).

`permission_mode` is recorded in the audit log — `bypassPermissions` sessions
are exactly the ones where the audit trail matters most. Note that hooks still
fire in bypass mode, which is why Sentinel works there at all.

Useful env: `CLAUDE_PROJECT_DIR` (project root) is set for hook commands.
Sentinel resolves its config relative to `CLAUDE_PROJECT_DIR` when present,
falling back to walking up from `cwd`.

## 3. Stdout/exit-code contract

### PreToolUse responses (always exit 0 + JSON)

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow" | "deny" | "ask",
    "permissionDecisionReason": "denied by rule no-credential-reads: read of ~/.aws/credentials"
  }
}
```

- `allow` → tool runs without prompting.
- `deny` → tool blocked; the reason is shown to the user **and fed back to the
  model**, which can adapt. Reasons must therefore be written to redirect, not
  just refuse.
- `ask` → falls through to Claude Code's normal permission prompt. This is
  Sentinel's "no opinion / needs a human" outcome and the `on_error` default.
- A fourth value `defer` exists (skip this hook, consult the next); Sentinel
  maps its no-match-with-`default: ask` case to `ask`, not `defer`, so the
  decision is visible in the prompt rather than silently delegated.

Exit code 2 also blocks (stderr becomes feedback), but Sentinel **never uses
exit 2 for decisions** — only the JSON contract. Exit 2 is reserved for nothing;
internal failures follow §4.

Malformed JSON on exit 0 is logged by Claude Code and **does not block** — i.e.
garbage output silently allows. This is why R2 in SPEC.md exists: Sentinel must
emit valid decision JSON on every code path, including its own crash handler.

### PostToolUse responses

PostToolUse cannot block (the tool already ran). Sentinel uses it purely for
audit (recording outcomes, linking via `tool_use_id`) and exits 0 with no
output. `decision: "block"` / `updatedToolOutput` exist but are not used in
v0.1.

### Output limits

Hook stdout is capped at 10,000 characters. Sentinel decision JSON is tiny;
reasons are capped at 500 chars defensively.

## 4. Failure semantics (R2 made concrete)

Every `sentinel hook pre` invocation wraps its entire body in a top-level
try/catch:

| Failure | Behavior |
|---------|----------|
| Unparseable stdin / unknown payload shape | Decision = policy `on_error` (default `ask`), reason explains; best-effort audit entry with raw payload digest |
| Policy file missing | Built-in default policy applies (and the response reason says so) |
| Policy file invalid | Decision = `on_error` of the *built-in* policy (`ask`), reason names the parse error and file |
| Audit log lock timeout / disk full | Decision still computed and returned; entry appended to `.sentinel/audit/overflow.jsonl` (inside the gitignored audit dir) without chaining; `status`/`verify` surface the overflow |
| Any uncaught exception | Crash handler emits `{permissionDecision: "<on_error>", permissionDecisionReason: "sentinel internal error: <class>"}` and exits 0 |

The process **always** exits 0 with valid JSON for `pre`. For `post` /
`session-*` it always exits 0 (output optional).

## 5. Performance budget

Hooks for the same matcher group run sequentially; Sentinel is in the critical
path of **every** tool call. Budget (SPEC R1): p95 < 200 ms total. Node startup
is ~50–80 ms of that, so the work (parse → analyze → evaluate → append → print)
gets < 100 ms. Implications: no dynamic imports in the hot path beyond what's
needed; policy parse results cached to `.sentinel/cache/policy-<hash>.json`
(path constants live in `src/types.ts`); no network, ever.

## 6. Install/uninstall mechanics

- Settings JSON is read, parsed, and **surgically merged**: Sentinel only
  appends/removes hook entries whose `command` is `sentinel` (or an absolute
  path ending in `/sentinel`). Existing user hooks, comments-by-convention,
  and unrelated keys are preserved byte-for-byte where possible (parse,
  modify, re-serialize with 2-space indent — documented as a known
  formatting caveat).
- A second `init` detects existing Sentinel entries and reports "already
  installed" (idempotent, R6).
- `uninstall` removes exactly the Sentinel entries, leaves `.sentinel/`
  (policy + audit log) untouched, and prints what it removed.
- If `sentinel` is not on PATH (e.g. not globally installed), `init` writes
  the absolute path to the running binary (`process.argv[1]` resolution via
  `npx`-aware logic) and warns that the hook is machine-specific. The clean
  path is a global/devDependency install; `init` detects and prefers bare
  `sentinel` when resolvable.

## 7. Event flow summary

```
Claude Code                     sentinel hook pre
    │  tool call pending             │
    ├── stdin: PreToolUse JSON ────▶ │ parse payload (zod, lenient-extra-fields)
    │                                │ adapter → AgentAction
    │                                │ risk engine → RiskAssessment
    │                                │ policy engine → Decision
    │                                │ audit append (chained)
    │ ◀── stdout: decision JSON ──── │ exit 0   (always)
    │  enforce decision
    │  ... tool runs (if allowed) ...
    ├── stdin: PostToolUse JSON ───▶ sentinel hook post
    │                                │ audit append (outcome, linked by tool_use_id)
    │ ◀──────────────── (no output)  │ exit 0
```

## 8. Verified ambiguities / cautions

- `tool_result` vs `tool_response`: accept both (see §2).
- Timeout units: seconds (600 default). Sentinel sets 10 explicitly.
- Multiple matcher-group ordering: assume sequential, configuration order.
- Remote/web sessions (`CLAUDE_CODE_REMOTE=true`): untested surface; Sentinel
  behaves identically but this is flagged in ROADMAP for validation.
