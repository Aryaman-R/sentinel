# Driftwood — a drift detector for documentation

Driftwood statically extracts verifiable claims from your markdown docs and
cross-references each one against the actual codebase, so stale documentation
gets caught in CI instead of being discovered by a confused human — or
silently swallowed by an AI agent.

## The problem

Documentation rots silently. Nothing fails when a README references a CLI
flag that was deleted three releases ago, when an onboarding guide names a
function that was renamed in a refactor, or when API docs describe routes
that no longer exist. Code has compilers, type checkers, and tests; docs have
nothing. Drift accumulates until someone follows the instructions, hits a
wall, and files an issue — or quietly stops trusting the docs altogether.

The modern twist makes this worse, and is the reason to build this now: AI
coding agents read documentation as ground truth. Claude Code, Cursor, and
similar tools routinely ingest READMEs, CONTRIBUTING guides, and
CLAUDE.md-style context files before touching code. A stale doc is no longer
a minor annoyance for a patient human who can cross-check against the source;
it is poisoned context that an agent will act on with full confidence. An
agent told that `deploy.sh --canary` exists will run it, fail, and burn a
loop recovering — or worse, find a plausible-looking near-match and do
something unintended. Teams adopting agents are effectively promoting their
docs to executable configuration without any of the validation that
executable things normally get.

The gap is structural. Doc linters check style (line length, heading order,
dead hyperlinks). Nothing in the mainstream toolchain checks whether the
*content* of a doc still corresponds to the code it describes.

## The product

Driftwood is a static-analysis CLI. It parses a repo's markdown files,
extracts "claims" — statements that can be mechanically verified against the
codebase — and checks each one. Claim types:

- **Symbol names**: function, class, type, and method names mentioned in
  prose or inline code spans.
- **File paths**: `src/auth/session.ts`, `./scripts/bootstrap.sh`.
- **CLI flags and subcommands**: `--dry-run`, `mytool sync --force`, checked
  against argument-parser definitions or `--help` output.
- **Environment variables**: `DATABASE_URL`, checked against where env vars
  are actually read.
- **HTTP endpoints**: `POST /api/v2/users`, checked against route
  registrations.
- **Config keys**: keys shown in YAML/TOML/JSON examples, checked against
  config schemas or struct definitions.
- **Code blocks**: fenced examples checked for parseability and for whether
  the APIs they call still exist with compatible signatures.

Output is a per-finding report with severity:

- **broken** — the referenced thing does not exist anywhere.
- **renamed** — it does not exist, but a high-confidence near-match does
  (edit distance plus git history); the suggested fix names the replacement.
- **suspicious** — it exists but something is off (flag exists with a
  different arity, endpoint exists under a different method, path exists but
  was moved and a redirect stub remains).

Each doc also gets a **freshness score** — a weighted ratio of verified to
total claims — so a team can see at a glance which docs to trust and which
to triage first.

Primary user stories:

1. A maintainer runs `driftwood check` locally and gets a ranked list of
   stale claims with suggested fixes, before cutting a release.
2. CI runs `driftwood ci` on every PR; a PR that deletes or renames a symbol
   still referenced by docs fails (or warns) with a pointer to the exact doc
   lines, so the doc update lands in the same PR as the code change.
3. A team preparing a repo for agent use runs `driftwood score` and gates
   which docs are included in agent context on a minimum freshness score.
4. An AI agent itself runs `driftwood check --json path/to/doc.md` before
   trusting a doc, treating low-scoring files as hints rather than facts.

## MVP scope

In:

- Markdown parsing (CommonMark + GFM) with precise source positions for
  every finding.
- Claim types: file paths, symbol names, CLI flags, env vars. These four
  cover most drift and have the cleanest verification stories.
- Symbol resolution for two languages at launch — TypeScript/JavaScript and
  Python — via tree-sitter, with a ctags fallback for everything else.
- `check` (human-readable report), `ci` (exit-code gate with inline
  annotations for GitHub Actions), `score` (per-doc freshness), all with
  `--json` output.
- Rename suggestions from fuzzy matching against the current symbol table.
- A suppression syntax (`<!-- driftwood-ignore: reason -->`) and a config
  file for path/claim-type allowlists. This must ship in the MVP; without an
  escape hatch the first false positive ends adoption.

Out (deliberately):

- HTTP endpoint and config-key claims (framework-specific, high
  false-positive risk; phase two).
- Code-block execution or type-checking of examples (valuable, expensive;
  phase two).
- Auto-fixing docs. Suggest, never rewrite, in v1.
- Prose-level semantic drift ("the description of this module is outdated").
  Driftwood checks mechanical claims only; it does not judge meaning.
- Hosted dashboard, badges, multi-repo aggregation.
- Non-markdown formats (reStructuredText, AsciiDoc, docstrings).

## Architecture sketch

Components:

1. **Doc scanner** — walks the repo, parses markdown into an AST, keeps
   byte-accurate source spans.
2. **Claim extractor** — pattern-based extraction over the AST. Inline code
   spans and fenced blocks are the primary signal; prose mentions are only
   extracted under conservative rules (see hard parts). Emits typed claims:
   `{type, value, doc, span, confidence}`.
3. **Codebase indexer** — builds a fact table from the repo: symbol table
   (tree-sitter queries per language), file tree, CLI surface (parsed from
   argparse/clap/commander/cobra definitions, with `--help` scraping as a
   configurable fallback), env-var reads (`os.environ`, `process.env`
   patterns). Cached and incrementally invalidated by file mtime/hash.
4. **Verifier** — joins claims against facts; on miss, runs the rename
   detector (Levenshtein/Jaro-Winkler against the symbol table, optionally
   confirmed via `git log -S` on the old name).
5. **Reporters** — terminal, JSON, GitHub Actions annotations, SARIF.

Data flow: docs → claims; code → facts; verifier joins the two and emits
findings; reporters render. Everything is a pure function of the working
tree, so results are deterministic and cache-friendly.

Suggested stack: Rust for the CLI (single static binary, fast cold start,
first-class tree-sitter bindings) with `pulldown-cmark` for markdown. A
plugin trait per language/claim-type keeps extractors and indexers
independently testable. No daemon, no network calls, no LLM in the core
path — determinism is the point. An optional LLM-assisted mode for
ambiguous prose claims can come later, clearly separated and never run in CI
by default.

## The hard parts

- **Claim extraction precision.** This is the project's central risk. The
  word `update` in prose is not a claim about a function named `update`. If
  Driftwood flags ordinary English as broken references, it gets uninstalled
  within a day. The MVP stance: backticked spans and fenced blocks are
  claims; bare prose almost never is, unless it matches a high-specificity
  pattern (a path with a slash and extension, a SCREAMING_SNAKE env var, a
  `--double-dash` flag). Precision over recall, always — a tool that catches
  60% of drift with near-zero false positives is useful; one that catches
  95% with a 10% false-positive rate is noise.
- **Distinguishing normative claims from incidental mentions.** "We removed
  `legacy_auth` in v3" mentions a symbol that *correctly* no longer exists.
  Changelogs, migration guides, and historical sections must be treated
  differently — by heuristic (file name, heading text like "Changelog" or
  "Deprecated", past-tense markers near the claim) and by configuration.
  Getting this wrong in either direction erodes trust.
- **Multi-language symbol resolution.** A doc may mention a TypeScript
  function, a SQL table, and a Terraform resource in one paragraph, with no
  language annotation. Resolution has to query every indexed language and
  reason about which namespace a mention plausibly belongs to. Monorepos
  with duplicate names across packages make "exists" itself ambiguous.
- **CLI surface extraction.** Argument parsers are code, not data;
  dynamically registered flags (loops, plugins, feature gates) defeat static
  parsing. `--help` scraping is the honest fallback but requires executing
  project code, which CI environments may not allow — so it must be opt-in
  and sandboxed, and the limitation documented plainly.
- **Rename detection quality.** Fuzzy matching produces tempting wrong
  answers (`getUser` vs `getUsers`). Suggestions need a confidence
  threshold, corroboration from git history where available, and honest
  "no suggestion" output below the bar.
- **Performance on large repos.** Indexing a million-line monorepo must
  finish in seconds in CI. Incremental indexing keyed on changed files is
  required from early on, not bolted on later.

## Differentiation

- **Link checkers** (lychee, markdown-link-check) verify URLs and anchors
  only. Driftwood verifies content claims; links are a minor subset.
- **Style linters** (markdownlint, Vale) check prose and formatting rules,
  not correspondence with code.
- **Doc generators** (Sphinx, TypeDoc, OpenAPI tooling) keep *generated*
  reference docs in sync but do nothing for hand-written READMEs, guides,
  and tutorials — which is where drift actually lives.
- **Doc-test runners** (Python doctest, Rust doc-tests, `mdbook test`)
  execute code blocks in one language within a narrow convention. Driftwood
  is cross-language, static, and covers claims that are not runnable code.
- **LLM "review my docs" workflows** are non-deterministic, slow, expensive
  at repo scale, and unsuitable as a CI gate. Driftwood is deterministic and
  fast, which is what a merge gate requires.

The agent-context angle is the wedge no incumbent occupies: as teams curate
CLAUDE.md and similar context files, a tool that mechanically certifies "the
claims in this doc match the code at this commit" becomes part of the agent
toolchain, not just the docs toolchain.

## Success criteria

- On five real mid-size open-source repos, ranked findings have at least
  90% precision (true drift) in the top 50 per repo, measured by manual
  audit.
- False-positive rate in CI mode low enough that pilot teams keep it
  enabled as a blocking check for 60 days without disabling claim types.
- Full check on a 500k-line repo completes in under 10 seconds warm, under
  60 seconds cold, in a standard CI runner.
- At least one documented case where Driftwood's freshness gate measurably
  reduced AI-agent task failures caused by stale context docs.
- Zero-config first run produces useful output on a typical TypeScript or
  Python repo — `driftwood check` with no setup finds real drift or
  honestly reports none.
