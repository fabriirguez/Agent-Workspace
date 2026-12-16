# Roadmap

## Released

- **v0.1.x — Foundation.** Read-only session monitor in Claude Desktop; official MCP SDK v2 and MCP Apps SDK; English interface with a string dictionary; version and capability metadata; separate development, staging and production environments (ADR-002, ADR-003).
- **v0.2.0 — Agent events.** The agent event engine, read-only agent tools and the Agent Explorer: a real agent tree in which parents are verified only from `Agent`/`Task` tool results, never inferred from names, ordering or process ids (ADR-004).
- **v1.0.0 — Engineering Command Center.** Task orchestration with approvals, Graphify graphs and Markdown vaults, provider adapters, project memory, the project registry and customization, portability and performance work, in one nine-section panel (ADR-005). Limitations and technical debt: `docs/LIMITATIONS.md`.

## Candidates after v1.0

- A ChatGPT API adapter, only with explicitly configured credentials.
- Deeper TRAE integration, if a supported interface appears.
- Multi-root task execution (choose the root per task).
- Retention for task files and run directories.
- Cross-project task notices in the panel.
- A time-window selector for Agents and Activity.

These are candidates, not commitments. Proposals are welcome as issues (`CONTRIBUTING.md`).
