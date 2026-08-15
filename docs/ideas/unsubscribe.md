# Unsubscribe — a privacy-first dark-pattern subscription auditor

Unsubscribe is a fully local tool that reads bank and card statement CSVs
the user exports themselves, finds recurring charges hiding behind messy
transaction strings, flags price creep, surprise annual renewals, and zombie
subscriptions — and then hands the user a curated, step-by-step playbook for
actually cancelling each one.

## The problem

The subscription economy has quietly optimized for forgetting. Most consumer
software, media, fitness, and even parking apps now bill on a recurring
basis, and the billing side of those businesses is engineered with dark
patterns that academic literature and regulators (the FTC's "click to
cancel" rulemaking, the EU's consumer-protection actions) have documented at
length:

- **Price creep.** A $7.99 plan becomes $9.49, then $11.99, announced in an
  email designed to be skimmed. Each step is small; the cumulative drift over
  three years is not.
- **Annual traps.** A free trial or a cheap monthly tier silently converts to
  a yearly charge ten or twelve months later, long after the user has
  forgotten the signup.
- **Zombie subscriptions.** Services the user stopped using a year ago that
  keep billing because cancellation requires a phone call, a chat queue, or a
  retention flow with four "are you sure" screens.

Surveys consistently find people underestimate their subscription spend by a
large factor. The market answer so far — Rocket Money, Trim, and similar —
asks the user to hand over their bank credentials or a Plaid connection to a
venture-backed company whose business model includes upsells and data use.
For a privacy-conscious user, "give a third party live read access to your
bank account so it can tell you that you waste money" is itself a dark
pattern. There is no good tool for the person who is willing to spend twenty
minutes exporting CSVs in exchange for keeping their financial data on their
own machine.

Why now: every major bank exposes CSV/OFX export; local-first software has a
real audience; and the analysis itself (fuzzy matching, recurrence
detection) is well within reach of a small, offline codebase. No cloud, no
account, no credentials.

## The product

Unsubscribe is a local CLI with an optional local-only web dashboard. The
user exports statements from each bank or card as CSV, points the tool at a
directory of those files, and gets an audit.

Core flow:

1. **Import.** The tool detects (or is told) each CSV's dialect and maps its
   columns to a canonical transaction schema: date, amount, currency, raw
   descriptor, account label.
2. **Normalize.** Fuzzy merchant normalization collapses the many descriptor
   variants of one merchant — `NETFLIX.COM 866-579-7172`, `NETFLIX *MEMBER`,
   `PAYPAL *NETFLIX` — into a single canonical merchant.
3. **Detect recurrence.** Per merchant, the tool looks for periodic charge
   patterns (monthly, every 4 weeks, quarterly, annual) tolerant of jitter
   in date and small variation in amount.
4. **Flag.** Each detected subscription gets annotations: price-creep
   history with a sparkline, an upcoming-annual-renewal warning with the
   projected date and amount, and a zombie score (recurring spend with no
   correlated activity signal the user can confirm or deny).
5. **Act.** For known merchants, the tool shows a cancellation playbook: the
   exact path through that merchant's cancellation maze, including the
   retention screens to expect, whether a call or chat is required, and the
   relevant regulatory hooks ("in the EU, cite Article…" / "FTC negative
   option rule requires…").

Primary user stories:

- As a user, I export six months of CSVs from two banks and one card, run
  `unsub audit ./statements/`, and get a ranked list of recurring charges
  with annual cost, last price change, and next expected charge date.
- As a user, I see that a service I forgot about renews annually in 19 days
  for $119, and the playbook tells me cancellation takes about four minutes
  via account settings, with the dark-pattern steps called out in advance.
- As a user, I mark subscriptions as "keep", "cancel", or "watch", and on the
  next audit the tool diffs against my decisions: confirms cancellations
  actually stopped billing, and flags any kept subscription whose price
  moved.
- As a contributor, I update a stale playbook via a pull request to the
  playbook repository, and the change ships to users on their next playbook
  sync.

Everything runs offline. The only optional network call is an explicit
`unsub playbooks update`, which pulls the community playbook pack — content
only, no telemetry, no upload of user data ever.

## MVP scope

In:

- CSV import with an interactive column-mapping step and saved per-bank
  import profiles; built-in profiles for a handful of common banks.
- Merchant normalization: rule pack of known descriptor patterns plus a
  generic fuzzy fallback (token cleanup, edit-distance clustering), with a
  manual merge/split override the tool remembers.
- Recurrence detection for monthly, 4-weekly, quarterly, and annual cadences
  with amount and date tolerance.
- Flags: price-creep timeline, annual-renewal forecast, simple zombie
  heuristic (user confirms usage; the tool has no activity data).
- Playbooks for the top ~50 consumer subscription merchants, stored as
  markdown-with-frontmatter in a separate content repository.
- CLI with `audit`, `list`, `show <merchant>`, `mark`, and `playbooks
  update`; plain-text and JSON output.
- Local state in a single SQLite file the user can inspect or delete.

Out (for now):

- Any direct bank connectivity (Plaid, OFX live feeds, screen scraping).
- Automated cancellation on the user's behalf (browser automation against
  retention flows is brittle and raises consent questions).
- OFX/QIF/PDF statement parsing — CSV only at first.
- Mobile apps, accounts, sync, or any hosted component.
- Budgeting features generally; this is a subscription auditor, not a
  personal-finance manager.

## Architecture sketch

Components:

- **Importer**: CSV dialect sniffing, column mapping wizard, per-source
  import profiles persisted to config. Emits canonical transactions.
- **Normalizer**: layered — (1) curated descriptor rules shipped with the
  playbook pack, (2) intermediary unwrapping (PayPal, Apple, Google Play,
  Stripe prefixes), (3) fuzzy clustering fallback, (4) user overrides, which
  always win and are stored locally.
- **Recurrence engine**: groups transactions per canonical merchant, fits
  candidate periods, scores them on interval regularity and amount
  stability, and emits subscription records with confidence.
- **Flag analyzers**: price-creep, annual-trap, and zombie analyzers that
  decorate subscription records independently.
- **Playbook pack**: versioned content repo of markdown files with
  frontmatter (merchant ids, descriptor patterns, last-verified date,
  difficulty rating, region notes). Synced as a signed tarball.
- **Interfaces**: CLI first; the dashboard is a small local web server
  rendering the same SQLite-backed data, bound to localhost.

Data flow: CSVs → importer → canonical transactions (SQLite) → normalizer →
merchant clusters → recurrence engine → subscriptions → flag analyzers →
audit report / dashboard, joined against the playbook pack by merchant id.

Suggested stack: TypeScript, Node CLI (commander or similar), better-sqlite3
for storage, a small embedded web UI (Vite + something light) for the
dashboard. No LLM dependency in the core; an optional offline-friendly
"explain this descriptor" assist could come later but must not be load-
bearing.

## The hard parts

- **CSV chaos is the real product.** There is no standard bank CSV. Date
  formats, debit/credit sign conventions, single-column vs two-column
  amounts, quoted descriptors with embedded commas, locale decimal
  separators, header rows that are marketing text — all vary per bank and
  sometimes per export screen within one bank. The import-mapping layer,
  with saved profiles and a forgiving wizard, is most of the first-run
  experience. If import is painful, nothing downstream matters.
- **Recurrence detection on messy data.** Real subscriptions skip months
  (paused accounts), shift dates (weekends, month-length), change amounts
  (taxes, FX, promos ending), and share descriptors with one-off purchases
  from the same merchant (Amazon order vs Prime). Distinguishing "price
  creep" from "variable usage billing" is genuinely ambiguous; the engine
  needs calibrated confidence and an easy correction loop rather than false
  certainty. A labeled test corpus of synthetic-plus-donated anonymized
  statements is required before the heuristics can be trusted.
- **Playbooks rot.** Cancellation flows are editorial content about hostile,
  frequently redesigned UIs. A playbook that says "Settings → Membership →
  Cancel" can be wrong within a quarter. The mitigation has to be designed
  in: every playbook carries a `last_verified` date and is automatically
  flagged stale past a threshold; the CLI surfaces staleness and offers a
  one-command "report outdated" that opens a prefilled issue; contributions
  are plain markdown PRs with a lightweight verification checklist; high-
  traffic merchants get periodic re-verification sweeps. Without an active
  contributor community this feature degrades into misinformation, so the
  honest fallback is that stale playbooks degrade gracefully to "here is the
  merchant's official cancellation URL" rather than wrong step-by-steps.
- **Privacy claims must be auditable.** The whole pitch is "your data never
  leaves the machine," so the codebase must make that checkable: no network
  code outside the playbook-sync module, and ideally a documented `--offline`
  mode that hard-disables sockets.

## Differentiation

- **Rocket Money / Trim / Emma**: require linked bank credentials, are
  hosted services, and monetize the relationship (premium tiers, negotiation
  fees). Unsubscribe is local, credential-free, and inspectable.
- **Plain budgeting tools (YNAB, Actual Budget, Firefly III)**: Actual and
  Firefly are local-first kin in spirit, but they are general ledgers;
  subscription detection, dark-pattern flags, and cancellation playbooks are
  not their focus. Unsubscribe could even export to them rather than
  compete.
- **Bank-built subscription views**: a few banks now show recurring charges,
  but only for that bank's accounts, with no cross-account view, no price
  history framing, and certainly no guidance through another company's
  cancellation maze.
- **Nothing pairs detection with cancellation editorial.** The playbook pack
  — community-maintained, staleness-aware documentation of cancellation
  mazes — is the moat, and it is useful standalone even to people who never
  run the analyzer.

This is a sibling idea to Sentinel and deliberately non-overlapping: Sentinel
governs what AI agents may do; Unsubscribe is a human-facing offline analysis
tool with no agent surface in scope.

## Success criteria

- A new user with exports from two arbitrary banks completes import in under
  ten minutes without reading docs.
- On the labeled test corpus, recurrence detection reaches ≥90% precision
  and ≥80% recall for monthly subscriptions, and ≥80% precision for annual
  ones; false "price creep" flags stay under 5%.
- At least 50 playbooks at launch, each verified within the prior 90 days;
  six months in, fewer than 20% are flagged stale, sustained by outside
  contributions (≥10 merged playbook PRs from non-maintainers).
- Users report concrete recoveries: the qualitative bar is unsolicited "this
  found a renewal I would have eaten" feedback; the quantitative proxy is
  subscriptions marked "cancel" later confirmed stopped in a follow-up audit.
- The privacy promise holds under inspection: a third party can verify from
  the source that no user data leaves the machine.
