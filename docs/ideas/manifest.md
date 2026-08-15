# Manifest

A supply-chain risk auditor for the post-xz-backdoor era. It reads your
lockfile and tells you which dependencies look like they are being taken
over, abandoned, or weaponized — before a CVE ever exists.

## The problem

The xz-utils backdoor (CVE-2024-3094) was not found by a vulnerability
scanner. It could not have been: there was no CVE until after a Microsoft
engineer noticed a half-second SSH slowdown. The attack was social. A
patient actor ("Jia Tan") spent two years earning commit access, pressured
a burned-out maintainer into a handoff, and shipped the payload through a
perfectly normal release process.

This is the shape of the modern supply-chain attack, and it repeats:

- **event-stream (2018)** — maintainer hands the package to a stranger who
  asked nicely; the stranger ships a bitcoin-wallet stealer.
- **ua-parser-js, coa, rc (2021)** — account takeovers followed by
  malicious publishes within hours.
- **node-ipc (2022)** — a trusted maintainer adds destructive
  "protestware" in a patch release.
- **Hundreds of typosquats and dependency-confusion packages** published
  to npm and PyPI every month, most carrying install-time payloads.

Every one of these had observable precursors in public metadata:
maintainer changes shortly before a publish, a new publisher identity, a
postinstall script that was not there last version, a package name two
edits away from something with a million downloads, a repository that went
quiet a year ago. CVE scanners (`npm audit`, Dependabot, Trivy) look at
none of this. They match versions against a database of *known* bad
versions, which by definition lags the attack by weeks or months.

Why now: AI-assisted development is inflating dependency trees faster than
anyone reviews them, registries have made publishing nearly frictionless,
and attackers have a documented, reusable playbook. The signal exists in
public APIs today; nobody has packaged it into a tool a developer can run
locally in CI without sending their dependency graph to a SaaS.

## The product

Manifest is a CLI. You point it at a lockfile; it produces a ranked risk
report and an exit code.

For each dependency (direct and transitive) it pulls registry metadata and
repository signals, then scores the package against a behavioral rubric:

- **Maintainer churn** — owner additions/removals, publisher identity
  changes, and especially handoffs that occur shortly before a release.
- **Publish-time anomalies** — a new version after long dormancy, a
  publish from a maintainer who has never published this package, version
  jumps, tarball contents diverging from the tagged source repo.
- **Install-script analysis** — static inspection of `postinstall` /
  `setup.py` / `build.rs`-adjacent hooks for network fetches, `eval` of
  remote content, shell-outs, and obfuscation markers (entropy, hex blobs,
  string concatenation of URLs).
- **Typosquat distance** — edit distance and keyboard-adjacency distance
  to high-download package names, weighted by the candidate's own age and
  download count.
- **Abandonment** — time since last release and last repo activity,
  open-issue decay, archived or deleted upstream repos.

Each signal contributes to a per-package score bucketed into LOW / MEDIUM
/ HIGH, with the evidence printed alongside — never a bare number.

Primary user stories:

1. *As a developer adding a dependency*, I run `manifest check <pkg>` and
   see in under ten seconds whether it has had a recent maintainer
   handoff, a suspicious install script, or a name suspiciously close to
   something popular.
2. *As a team lead*, I add `manifest audit --policy .manifest.yml` to CI;
   the build fails when a HIGH-risk package enters the lockfile, with a
   readable explanation in the job log and an explicit allowlist mechanism
   for accepted risks.
3. *As a security engineer*, I run `manifest audit --format json` across
   all repos nightly and diff the results, so a maintainer handoff in a
   transitive dependency shows up as a change, not a surprise.
4. *As an open-source maintainer*, I run Manifest against my own package
   to see what downstream auditors will flag.

## MVP scope

In:

- npm: `package-lock.json` (v2/v3) and `pnpm-lock.yaml` parsing; full
  transitive graph.
- Registry collectors: npm registry metadata (maintainers, publish times,
  dist-tags, tarball URLs) and GitHub repo activity via REST API.
- The five rubric signals above, with a transparent, documented weighting.
- Static install-script analysis for JavaScript (tarball download, hook
  extraction, pattern + entropy checks; no execution).
- Typosquat check against a bundled snapshot of the top ~10k npm names.
- `manifest audit` (full lockfile), `manifest check <pkg>` (single
  package), terminal and JSON output, exit-code policy gate with a YAML
  policy file and per-package allowlist entries with expiry dates.
- On-disk response cache with TTLs, so repeated CI runs are cheap and a
  degraded "cache-only" mode works without network.

Out (deliberately):

- pip/PyPI support — second milestone, after the npm rubric stabilizes.
- Dynamic analysis or sandboxed execution of install scripts.
- CVE/vulnerability database matching — `npm audit` and friends already
  do this; duplicating it dilutes the point.
- SBOM generation, license auditing, web dashboard, hosted service.
- Auto-remediation (opening PRs, pinning versions on the user's behalf).
- Runtime monitoring of any kind — that is Sentinel's territory; Manifest
  judges what you are about to install, not what running code does.

## Architecture sketch

Components:

1. **Lockfile parser** — normalizes npm/pnpm lockfiles into a flat list of
   `(name, version, integrity, isDirect)` records.
2. **Collectors** — one per data source (npm registry, GitHub, tarball
   fetcher). Each takes a package record and returns typed facts. All
   collectors go through a shared HTTP layer that handles rate limiting,
   ETag revalidation, and the cache.
3. **Cache** — content-addressed SQLite store keyed by
   `(source, package, version)` for immutable facts (tarball analysis)
   and `(source, package, ttl-window)` for mutable ones (maintainer
   lists). This is the component that makes CI usage viable.
4. **Analyzers** — pure functions from facts to findings: churn analyzer,
   publish-anomaly analyzer, script analyzer, typosquat analyzer,
   abandonment analyzer. No I/O, fully unit-testable against fixture
   data.
5. **Scorer** — combines findings into a bucketed score per package using
   a declarative rubric file shipped with the tool (and overridable).
6. **Policy engine** — evaluates scores against `.manifest.yml`
   (thresholds, allowlist, expiries) and decides the exit code.
7. **Reporters** — terminal (ranked, evidence-first), JSON, and a SARIF
   emitter so findings render in GitHub code scanning.

Data flow: lockfile → parser → per-package fan-out to collectors (bounded
concurrency, cache-first) → facts → analyzers → findings → scorer →
policy engine → reporter + exit code.

Suggested stack: Rust for a single static binary with no runtime
dependency (a supply-chain tool that drags in 400 npm packages undermines
itself), `tokio` + `reqwest` for the collectors, `rusqlite` for the
cache, `tree-sitter` for install-script parsing. Distribution as a bare
binary plus a thin GitHub Action wrapper.

## The hard parts

- **Live API dependence.** Unauthenticated GitHub allows 60 requests an
  hour; a medium lockfile has 1,500 packages. The tool must batch
  (registry endpoints return maintainer history in bulk), cache
  aggressively, degrade gracefully (score with partial facts and say so),
  and support a fully offline mode that runs from cache and a published
  dataset snapshot. Getting this wrong makes the tool unusable in CI,
  which is where it earns its keep.
- **Heuristic precision.** Maintainer handoffs are usually benign;
  dormant-then-active is what a maintainer returning from parental leave
  looks like. If the report cries wolf, developers will allowlist
  everything and the tool becomes ritual. Mitigations: score on
  *conjunctions* (handoff AND new publisher AND install-script change),
  default the CI gate to HIGH only, show evidence not adjectives, and
  benchmark continuously against a labeled corpus of confirmed-malicious
  and known-good packages. Precision on HIGH is the metric that matters;
  recall claims are unfalsifiable and should not be marketed.
- **Install-script static analysis is shallow by nature.** Obfuscated
  malware will evade pattern matching; the honest framing is "flags the
  careless and the lazy, raises cost for the careful." Entropy and
  remote-fetch detection catch most observed real-world payloads, but the
  tool must never imply a clean script is safe.
- **Typosquat scoring cuts both ways.** Legitimate forks and scoped
  variants (`fast-deep-equal` vs `deep-equal`) sit at small edit
  distances. Age, download count, and shared maintainers must dampen the
  signal, and the popular-names snapshot needs a refresh pipeline.
- **Ground truth is scarce.** There are perhaps a few hundred
  well-documented malicious-package incidents with surviving metadata.
  Building and maintaining the evaluation corpus (partly from OpenSSF's
  malicious-packages dataset) is unglamorous and load-bearing.

## Differentiation

- **`npm audit` / Dependabot / Trivy / Grype** — known-CVE matching.
  Manifest is explicitly pre-CVE; it scores behavior, not databases. The
  tools compose rather than compete.
- **Socket.dev** — the closest neighbor, and good. It is a SaaS: analysis
  happens on their servers, the interesting heuristics are proprietary,
  and pricing gates team use. Manifest is local-first and open: one
  binary, your network, a rubric you can read and override, results you
  can diff in git. For organizations that cannot ship dependency graphs
  to a third party, that is not a preference but a requirement.
- **OpenSSF Scorecard** — measures a *project's* security hygiene
  (branch protection, fuzzing, CI). It is repo-centric and
  practice-oriented. Manifest is package-version-centric and
  attack-oriented: it asks "does this specific release look like a
  takeover," which Scorecard does not attempt. Manifest can consume
  Scorecard results as one input signal.
- **GuardDog (Datadog)** — pattern-scans individual package artifacts for
  malware markers. Useful, and roughly equivalent to Manifest's script
  analyzer alone; it has no maintainer-history, publish-anomaly, or
  lockfile-graph dimension and no policy gate.

The defensible edge is the combination: behavioral heuristics across
registry history, not just artifact contents; local-first operation with
honest offline degradation; and a CI gate quiet enough that teams leave
it on.

## Success criteria

- `manifest audit` on a 1,500-package lockfile completes in under 60
  seconds cold and under 5 seconds warm-cache, within default API limits.
- On the labeled corpus, ≥90% of confirmed-malicious package versions
  score HIGH or MEDIUM, with HIGH-precision ≥80% on a sample of popular
  legitimate packages.
- Retrospective wins: the tool, pointed at historical lockfiles, flags
  event-stream@3.3.6 and ua-parser-js@0.7.29 as HIGH using only metadata
  available before public disclosure. This becomes the demo.
- At least 20 repositories outside the authors' orbit run the CI gate for
  30 consecutive days without disabling it — the real measure of
  acceptable noise.
- A pip/PyPI collector lands without changes to analyzers or scorer,
  validating that the rubric is registry-agnostic.
