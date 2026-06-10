# Sentinel Architecture

> How the system is put together and why. Module boundaries here are also
> work-assignment boundaries for implementation (see HANDOFF.md).

## 1. Stack

- **TypeScript, ESM, Node ≥ 20.** The audience lives in the Node ecosystem
  (Claude Code itself is Node); npm is the natural distribution channel; TS
  gives us checked contracts between independently-implemented modules.
- **Runtime deps, deliberately minimal:** `commander` (CLI), `yaml` (policy
  parsing), `zod` (validating untrusted input: hook payloads, policy files,
  audit entries), `picocolors` (terminal color, zero-dep). Nothing else.
  No shell-parsing dep (we own it — RISK.md §2), no glob dep (we own a small
  matcher — auditable semantics, POLICY.md §4), no TUI framework (watch is a
  stream renderer).
- **Dev:** `typescript`, `vitest`, `tsup` (bundle to `dist/`), `@types/node`.
- **Distribution:** npm package `@aryaman-r/sentinel`, `bin: {sentinel}`.
  tsup bundles to a single ESM file per entry to keep hook-path startup fast.

## 2. Module map

```
src/
├── types.ts                 # ALL shared contracts (AgentAction, RiskAssessment,
│                            #   Decision, AuditEntry, Policy*, …). No logic. Frozen first.
├── shell/
│   ├── tokenize.ts          # linear-scan tokenizer (RISK.md §2)
│   ├── parse.ts             # tokens → SimpleCommand[] (+ nesting, redirects)
│   └── index.ts
├── risk/
│   ├── sensitive-paths.ts   # data table: path patterns → sensitivity class
│   ├── paths.ts             # extraction, normalization, scope classification
│   ├── detectors/           # one file per detector family
│   │   ├── filesystem.ts  credentials.ts  network.ts  packages.ts
│   │   ├── obfuscation.ts vcs.ts  privilege.ts  system.ts  container.ts  database.ts
│   │   └── index.ts         # registry: Detector[]
│   ├── modifiers.ts         # level modifier logic (RISK.md §6)
│   └── analyze.ts           # analyze(action, ctx) → RiskAssessment  (pure)
├── policy/
│   ├── schema.ts            # zod schema for the YAML (POLICY.md §2–§5)
│   ├── load.ts              # resolution order, extends flattening, cache
│   ├── glob.ts              # the glob matcher (POLICY.md §4 dialect)
│   ├── evaluate.ts          # evaluate(policy, action, risk) → Decision  (pure)
│   ├── lint.ts              # shadowing, unscoped-allow, … (POLICY.md §9)
│   └── builtin/             # default.yaml, strict.yaml (copied to dist)
├── audit/
│   ├── entry.ts             # canonical serialization + sha256 chaining
│   ├── writer.ts            # locked append, rotation, overflow path
│   ├── reader.ts            # streaming read + filters
│   ├── verify.ts            # chain verification with precise failure reporting
│   └── redact.ts            # secret-pattern redaction, input truncation+digest
├── adapters/
│   ├── types.ts             # AgentAdapter interface
│   └── claude-code.ts       # payload zod-parse → AgentAction; Decision → hook JSON
├── cli/
│   ├── index.ts             # commander wiring, global error handler
│   ├── hook.ts              # sentinel hook <pre|post|session-start|session-end>
│   ├── init.ts  uninstall.ts  status.ts
│   ├── log.ts  watch.ts  verify.ts
│   ├── test.ts              # sentinel test (dry-run evaluation)
│   └── policy.ts            # sentinel policy check
└── render/
    ├── format.ts            # entry → colored line; risk badges; reason wrapping
    └── watch.ts             # follow-mode renderer (tail + poll, TTY-aware)
```

**Dependency rule (enforced by review):** `shell`, `risk`, `policy`, `audit`
never import from `adapters`, `cli`, or `render`. `adapters` is the only
module that knows Claude Code field names. `cli` composes everything. Success
criterion 5 in SPEC.md (§8) falls out of this rule.

## 3. The hot path (`sentinel hook pre`)

```
stdin ─▶ adapters/claude-code.parsePayload     (zod, lenient to extra fields)
      ─▶ adapters/claude-code.toAgentAction    (normalize: tool kind, command, paths)
      ─▶ risk/analyze                          (pure; shell parse happens here)
      ─▶ policy/load                           (cached parse; see below)
      ─▶ policy/evaluate                       (pure)
      ─▶ audit/writer.append                   (locked, chained; ONLY I/O besides stdin/out)
      ─▶ adapters/claude-code.toHookResponse   (decision JSON)
      ─▶ stdout, exit 0
```

Wrapped in the crash handler from INTEGRATION-CLAUDE-CODE.md §4. Performance
budget per stage (p95, warm): parse+normalize 5 ms, analyze 10 ms, policy
load 10 ms (cache hit), evaluate 5 ms, audit append 30 ms, serialize 1 ms.
Node startup dominates; tsup-bundled single file, no top-level awaits, lazy
imports for non-hook commands.

**Policy cache:** `policy/load` stores the validated, extends-flattened policy
as JSON at `.sentinel/cache/policy-<sha256-of-inputs>.json`, keyed by the
content hashes of every file in the extends chain. Cache hit skips YAML+zod
entirely. Invalidation = key change; stale entries garbage-collected
opportunistically (keep last 5).

## 4. Audit log design

**Files:** `.sentinel/audit/audit.jsonl` (active), rotated to
`audit-<YYYY-MM-DD>-<n>.jsonl` at 50 MB. The chain spans rotations (each
file's first entry links the previous file's last hash; `verify` walks all
files in order).

**Entry (canonical form — field order fixed by serializer, not JSON.stringify
happenstance):**

```jsonc
{
  "seq": 1042,                    // monotonic across rotations
  "ts": "2026-06-10T14:02:38.115Z",
  "event": "decision",            // decision | outcome | session
  "session": { "id": "…", "agent": "claude-code", "permissionMode": "auto" },
  "action": {                     // normalized AgentAction (redacted, truncated)
    "tool": "Bash",
    "kind": "exec",
    "summary": "rm -rf ./dist",   // human line, post-redaction
    "inputDigest": "sha256:…",    // digest of FULL raw tool_input (pre-truncation)
    "inputPreview": "…",          // ≤ settings.max_input_preview chars, redacted
    "paths": [{ "path": "/p/dist", "scope": "project" }]
  },
  "risk": { "level": "low", "findings": [ /* compact form */ ] },
  "decision": { "action": "allow", "rule": "allow-build-cleanup", "reason": null },
  "policy": { "name": "acme-api", "hash": "sha256:…" },
  "links": { "toolUseId": "toolu_…" },   // joins decision↔outcome
  "prev": "sha256:…",             // hash of previous entry (or genesis constant)
  "hash": "sha256:…"              // sha256(canonical-json(entry minus hash))
}
```

**Chaining:** `hash = sha256(canonicalize(entry \ hash))` where `canonicalize`
is our own stable serializer (sorted keys, no whitespace, UTF-8). `prev` of
entry N = `hash` of N−1; genesis `prev` = `"sha256:genesis"`. `verify`
recomputes every hash and link, and reports the first divergence with seq,
file, and byte offset — plus continues to report total damage extent.

**Concurrency:** appends are serialized with a lock directory
(`.sentinel/audit/.lock`, `mkdir`-based — atomic on POSIX, no dep), 25 ms
retry, 2 s timeout, stale-lock break at 10 s (with a `lock-broken` audit
note). On timeout: the decision still returns; the entry goes to
`audit.overflow.jsonl` un-chained, and `status`/`verify` surface the overflow
count. Trade-off accepted: a gap in the chain is *visible*, which is the
property we actually need (R4 is tamper-*evident*, not tamper-*proof*).

**Why not SQLite:** JSONL is greppable, diffable, streams without a driver,
appends are crash-safe to the last complete line, and the chain provides the
integrity SQLite wouldn't anyway. Revisit if/when query perf matters (roadmap:
optional index sidecar).

**Redaction (R5):** before writing, `redact.ts` masks values matching secret
shapes (AWS keys `AKIA…`, `ghp_…`/`gho_…`, `sk-…`/`sk-ant-…`, JWTs, PEM blocks,
`password=…`/`Authorization: Bearer …` shapes, high-entropy ≥32-char base64
runs in assignments) with `«redacted:<kind>»`. Digest is computed over the
**raw** input first, so redaction never hides whether two entries had
identical input.

## 5. Adapter interface

```ts
interface AgentAdapter {
  readonly name: string;                                   // "claude-code"
  parseEvent(stdin: string): AdapterEvent;                 // throws AdapterParseError
  toHookResponse(decision: Decision, event: AdapterEvent): string | null;
  install(opts: InstallOptions): InstallResult;            // settings.json surgery
  uninstall(opts: InstallOptions): InstallResult;
}
```

`AdapterEvent` = `{ kind: "pre" | "post" | "session-start" | "session-end",
action?: AgentAction, outcome?: ActionOutcome, session: SessionInfo, raw: unknown }`.
Everything downstream of the adapter speaks only `AgentAction`/`Decision`.
A future `opencode.ts` or `sdk.ts` adapter implements this interface and
registers in one map in `cli/hook.ts`.

## 6. `watch` design (v0.1)

Not a full-screen TUI. A TTY-aware follow renderer: poll-tail the active
audit file (fs.watch + fallback 250 ms poll; rotation-aware by re-statting
the path), render each new entry as 1–2 lines — time, tool, summary, risk
badge, decision badge, rule — with `--min-risk` / `--denied-only` filters.
Header line shows policy name + session count. Ctrl-C exits with a one-line
session summary (counts by decision/risk). Non-TTY stdout ⇒ plain lines, no
color (pipe-friendly). The full-screen dashboard is ROADMAP.md material; a
stream is what a second terminal actually wants anyway.

## 7. Init / uninstall mechanics

See INTEGRATION-CLAUDE-CODE.md §6 for settings surgery. Additionally `init`:
creates `.sentinel/` (policy.yaml from the chosen template via
`--policy default|strict`, default `default`), `.sentinel/audit/`,
appends `.sentinel/cache/` + `.sentinel/audit/` to `.gitignore` (policy stays
committable — that's the point), and prints a "what just happened + try
`sentinel test`" summary. Flags: `--local`, `--user`, `--policy`, `--force`,
`--dry-run` (prints the would-be settings diff).

## 8. Error-handling doctrine

- Library modules throw typed errors (`PolicyError`, `AuditLockError`,
  `AdapterParseError`); only `cli/` catches.
- `cli/hook.ts` implements the R2 table (INTEGRATION-CLAUDE-CODE.md §4):
  every path emits valid decision JSON, exit 0.
- All other commands: human-readable error to stderr, exit 1 (usage errors
  exit 2, distinct for scripting).
- Audit failures never change a decision that was already computed; they
  change where the record lands (overflow) and what `status` reports.

## 9. Testing strategy (R8)

- **Unit:** per module, colocated `*.test.ts`. Shell parser and glob matcher
  get table-driven specs; detectors get positive/negative/adversarial trios;
  policy evaluator gets a semantics table straight from POLICY.md §4.
- **Corpus:** `tests/corpus/adversarial.yaml` gate (RISK.md §8).
- **E2E:** `tests/e2e/` runs the **built** CLI (`node dist/cli.js`) in temp
  dirs: init → settings diff assertions; fixture PreToolUse payloads on stdin
  → decision JSON assertions; crash-handler fuzz (truncated/garbage stdin ⇒
  valid `ask` JSON); log append/verify/tamper-detect round-trip; latency
  smoke (p95 budget, generous CI multiplier).
- **Fixtures:** `tests/fixtures/payloads/*.json` — real-shaped hook payloads
  per INTEGRATION-CLAUDE-CODE.md §2, including a `tool_response`-named legacy
  variant.
- **CI:** GitHub Actions — typecheck, lint (`tsc --noEmit` + eslint optional;
  v0.1 ships tsc-strict only), vitest, build, e2e on the build, corpus gate.

## 10. Decision records (condensed ADRs)

1. **TS/Node over Go/Rust** — audience, hooks are CLI-spawned (startup cost
   acceptable within budget), npm distribution. Re-evaluate if budget fails.
2. **Own shell parser** — fail-closed control, adversarial posture, no
   inherited edge cases. Cost: corpus upkeep. (RISK.md §2.)
3. **First-match-wins policy** — auditable precedence model. (POLICY.md §6.)
4. **JSONL + hash chain over SQLite** — §4 above.
5. **Stream watch over TUI framework** — zero deps, pipe-friendly, the
   dashboard is additive later. (§6.)
6. **`ask` as universal fallback** — Sentinel's uncertainty becomes the
   human's prompt, never a silent allow/deny. (SPEC R2.)
7. **deny-reasons address the model** — denial text is a steering channel,
   written to redirect the agent productively. (SPEC §4.)
