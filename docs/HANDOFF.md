# HANDOFF — Implementation Guide for Agents

> You are implementing one work package of Sentinel. Read this file, then
> SPEC.md for intent, then the doc(s) named in your package. The contracts in
> `src/types.ts` are frozen — code to them; if a contract is wrong, stop and
> report rather than silently changing it.

## Ground rules

1. **File ownership is strict.** Touch only the files listed in your package.
   Shared files (`src/types.ts`, `package.json`, `tsconfig.json`, vitest
   config) are read-only for implementers.
2. **No new dependencies.** The dependency set (ARCHITECTURE.md §1) is closed.
   If you believe you need one, you don't; hand-roll the focused version.
3. **Module dependency rule:** `shell/`, `risk/`, `policy/`, `audit/` must not
   import from `adapters/`, `cli/`, `render/`. Only `adapters/claude-code.ts`
   may mention Claude Code field names.
4. **Tests ship with code.** Colocated `*.test.ts`, vitest. Every exported
   function has tests; detectors need positive + negative + adversarial cases.
   Your package is done when `npx vitest run <your dirs>` and
   `npx tsc --noEmit` both pass.
5. **Fail-closed, typed errors, no `any`.** `unknown` + zod at trust
   boundaries; typed error classes from ARCHITECTURE.md §8; `strict` tsconfig
   is non-negotiable.
6. **Determinism.** No `Date.now()`/randomness inside pure modules — clocks
   enter via parameters (the audit writer takes a clock function; tests inject).
7. **User-facing text follows SPEC.md §9 tone** — calm, specific, lowercase
   risk levels in data, no exclamation marks.

## Work packages

### WP1 — shell parser (`src/shell/`)
Spec: RISK.md §2. Deliver `tokenize.ts`, `parse.ts`, `index.ts` exporting
`parseCommand(input: string): ParseResult` per types.ts. Linear scan, total,
100 KB cap, recursion depth cap 16. Heredocs/arith ⇒ `partial`. Table-driven
tests incl. every fail-closed case in the spec.

### WP2 — risk engine (`src/risk/`)
Spec: RISK.md §3–§7. Depends on WP1 (import from `../shell/`).
`analyze(action, ctx)` pure. Sensitive-path table as data. One detector file
per family; registry in `detectors/index.ts`. Modifiers per §6 with messages.
Also owns `tests/corpus/adversarial.yaml` + its runner test (≥40 cases to
start, covering every family in §8's list; schema
`{input, minExpectedLevel, mustIncludeCategory?, acceptedLimitation?}` —
the gate math in §8 lives in YOUR runner test, nowhere else).

### WP3 — policy engine (`src/policy/`)
Spec: POLICY.md (all). `glob.ts` implements the §4 dialect (own code, with
spec table tests). `schema.ts` zod-validates; unknown keys error. `load.ts`
resolution + extends flatten + content-hash cache under `.sentinel/cache/`.
`evaluate.ts` pure, implements §6 exactly. `lint.ts` per §9 (shadowing may be
conservative). `builtin.ts` exports the default/strict policy YAML as string
constants — **transcribe the literal blocks in POLICY.md §8 verbatim** — and
also write `examples/policies/default.yaml` + `examples/policies/strict.yaml`
with identical content, plus a unit test asserting the mirrors match the
constants byte-for-byte.

### WP4 — audit log (`src/audit/`)
Spec: ARCHITECTURE.md §4. Canonical serializer (sorted keys) in `entry.ts`;
mkdir-lock writer with rotation + overflow; streaming reader with filters
(`--last/--session/--min-risk/--decision/--since`); `verify.ts` reporting
first divergence + extent; `redact.ts` per the secret-shape list. Tests:
chain round-trip, tamper detection (edit/delete/truncate/reorder),
concurrent-append serialization (spawn real parallel appends), redaction
table, rotation spanning.

### WP5 — claude-code adapter (`src/adapters/`)
Spec: INTEGRATION-CLAUDE-CODE.md (all). `types.ts` (AgentAdapter interface
from ARCHITECTURE.md §5) + `claude-code.ts`: zod payload parse (lenient to
extra fields, `tool_result ?? tool_response`), normalization to AgentAction
(tool kinds: Bash→exec, Write/Edit/NotebookEdit→file-write, Read→file-read,
WebFetch/WebSearch→network, mcp__*→mcp, else other), decision→hook JSON,
settings.json install/uninstall surgery (idempotent, surgical, `--dry-run`
diff support). Fixtures in `tests/fixtures/payloads/`.

### WP6 — CLI + render (`src/cli/`, `src/render/`)
Spec: SPEC.md §4, ARCHITECTURE.md §3 §6 §8 (**§8.1 CLI contract is
normative** — flags, grammars, exit codes exactly as tabled),
INTEGRATION-CLAUDE-CODE.md §4. Depends on WP1–WP5. commander wiring;
`hook.ts` hot path + crash handler (the R2 table, exactly);
`init/uninstall/status` (status includes the silent-install warning,
INTEGRATION §1); `log/watch/verify`; `test`; `policy check`.
`render/format.ts` single source of entry formatting for log/watch/test.

### WP7 — e2e + CI (`tests/e2e/`, `.github/workflows/ci.yml`)
Spec: ARCHITECTURE.md §9. Runs the **built** artifact in temp dirs. Includes
the fuzz set (garbage stdin ⇒ valid ask JSON, exit 0), the latency smoke,
and exit-code assertions per ARCHITECTURE §8.1. The corpus gate is just part
of the unit suite (WP2 owns the math) — CI runs vitest, nothing more.
CI: Node 20 + 22 matrix, typecheck → unit → build → e2e.

## Release checklist (not a work package)

Before any tagged release: re-verify the hook registration shape and payload
field names against the pinned Claude Code version (INTEGRATION §1/§8), and
run one real Claude Code session against a scratch install asserting a
`session` + `decision` entry lands in the audit log (the silent-fail-open
class of bug cannot be caught by fixture e2e).

## Order and parallelism

WP1 → WP2 sequential. WP3, WP4, WP5 parallel with each other and with
WP1→WP2. WP6 after all of WP1–WP5. WP7 after WP6. Integration fixes happen
in a dedicated pass after WP6 — implementers do not reach outside their
package to fix others' code; report mismatches instead.

## Definition of done (whole project)

`npm run build && npm test` green; `node dist/cli.js init` in a scratch repo
produces a working install whose hooks return correct decisions for the
fixture corpus; SPEC.md §8 success criteria 1–5 demonstrably hold.
