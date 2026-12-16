# Agent event probe (diagnostic, Phase 1B.1)

Minimal tooling used to establish which Claude Code hook events and fields can support a verified agent hierarchy. It is not part of the MCP server, the UI or any deployment. The production engine that superseded the probe collector is in `events/` (ADR-004); never register the probe collector as a hook.

| File | Purpose |
|---|---|
| `normalize.mjs` | Privacy filter: keeps allowlisted lifecycle metadata, keyed pseudonyms of identifiers and payload key names; drops everything else |
| `collector.mjs` | Hook command: silent, always exit 0, bounded input and time, appends one normalized line per event (mode 0600) |
| `analyze.mjs` | Relationship provenance: verified immediate parent only from `Agent` tool results; otherwise session membership or unknown |
| `lab.mjs` | Isolated experiment runner: throwaway project, `--settings` with only the probe hooks, `--setting-sources local`, no MCP servers, read-only tool allowlist, clean environment |
| `engine-lab.mjs` | The same isolation for the v0.2.0 engine: runs real sessions through the production hook groups (`deploy/hooks.mjs`) and `events/collector.mjs` with a stand-in project root in a scratch home, scans the raw log for leaks and reads it with the real reader |

Rules:

- Never register the collector in user, project or managed settings. The lab passes it with `--settings` for single sessions only.
- Keep experiments bounded: a cheap model, harmless files, read-only tools.
- Only sanitized, relabelled traces leave the lab (the suite replays them from `test/fixtures/evidence/`); delete the lab directory, including its pseudonym key, afterwards.

Example (from the repository root, with Node 22):

```sh
node probe/agent-events/lab.mjs --lab <new empty dir> --claude ~/.local/bin/claude \
  --node "$(command -v node)" --out <evidence.json> [--only parallelNested,resume,interrupt,killed]
```

Findings: `docs/AGENT-EVENTS-RESEARCH.md`. Proposed engine: `docs/ADR-004-agent-event-engine.md`.
