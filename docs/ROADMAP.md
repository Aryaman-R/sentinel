# Roadmap

v0.1 scope is fixed in SPEC.md §6. Beyond it, in rough priority order:

## v0.2 — breadth
- **Second adapter** (Claude Agent SDK `canUseTool` / OpenHands / opencode)
  — proves the adapter seam; pick whichever has the most stable hook API at
  the time.
- **`sentinel report`** — per-session markdown/HTML summary (actions by risk,
  denials, timeline) suitable for pasting into a PR or incident doc.
- **Windows support** — path scoping, settings locations, lock strategy.
- **Policy `--strict` CI mode** — `sentinel policy check --strict` + a
  documented GitHub Action snippet gating policy changes.

## v0.3 — depth
- **Full-screen `watch` dashboard** (alt-screen, session lanes, live counts).
- **Interpreter peek** — shallow AST scan of `python -c` / `node -e` strings
  (RISK.md §7 limitation).
- **Index sidecar** for `log` queries over large histories.
- **Per-rule rate/dwell conditions** (e.g. allow ≤ N package installs per
  session before escalating to ask).

## v0.4+ — team surface
- **Log shipping** (append-only push to S3/GCS with the chain intact;
  `verify --remote`).
- **Org policy distribution** (managed-settings style: a base policy fetched
  and pinned by hash).
- **Model-assisted second opinion** — optional, *advisory-only* LLM review of
  medium+ actions; never a silent decision-maker (keeps R7 determinism: the
  deterministic engine decides, the model annotates).
- **Attestation** — periodic chain-head signing (sigstore/TSA) so even
  log-deletion is provable after the fact.

## Non-goals we intend to keep
Sandboxing/virtualization (compose with containers instead), network
proxying, being an agent framework, anything that requires Sentinel itself
to call out to the network in the hook hot path.
