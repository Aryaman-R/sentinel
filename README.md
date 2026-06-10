# Sentinel

**A policy firewall and flight recorder for AI agent actions.**

> Status: under active initial development. Design documents live in
> [docs/](docs/) — start with [docs/SPEC.md](docs/SPEC.md).

AI coding agents run shell commands, write files, and reach the network on
your machine. Sentinel intercepts every action through the agent's native
hook mechanism, evaluates it against a version-controlled YAML policy,
classifies its risk deterministically, and records everything in a
tamper-evident audit log.

Full README with quickstart lands with the v0.1 implementation.
