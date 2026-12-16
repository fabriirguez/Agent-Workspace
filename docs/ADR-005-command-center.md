# ADR-005 — Engineering Command Center architecture (v1.0)

Status: **accepted** (program baseline). Builds on ADR-002 (MCP SDK and MCP Apps), ADR-003 (deployment) and ADR-004 (agent events).

## Context

v0.2.0 observes agents. v1.0 lets the owner coordinate engineering work from the Claude Desktop conversation and the panel:
- create and run tasks with approved providers;
- review results independently;
- consult project knowledge and memory;
- manage projects, profiles and settings.

All of this stays local-first, project-isolated and least-privilege.

## Decision

### Module layout and ownership

| Area | Modules | Contract | Owner |
|---|---|---|---|
| Registry and configuration | `shared/projects.mjs`, `shared/workspace-contract.mjs`, `workspace/` | — | lead |
| Agent events (v0.2) | `events/`, `shared/agents-contract.mjs` | agents | lead |
| Tasks, providers, integrations | `tasks/`, `providers/`, `tools/tasks.mjs`, `tools/integrations.mjs` | `shared/tasks-contract.mjs`, `shared/integrations-contract.mjs` | tasks workstream |
| Knowledge | `knowledge/`, `tools/knowledge.mjs` | `shared/knowledge-contract.mjs` | knowledge workstream |
| Memory, context, handoff, settings, portability, admin CLI | `memory/`, `portability/`, `admin/`, `tools/memory.mjs`, `tools/settings.mjs` | `shared/memory-contract.mjs`, `shared/settings-contract.mjs` | memory workstream |
| Panel | `ui/` | all of the above | frontend workstream |
| Server wiring, security, integration, docs | `server.mjs`, `tools/kit.mjs`, `tools/index.mjs`, `docs/` | — | lead |

- **Tool modules.** Each workstream exposes its MCP tools as definitions (`tools/kit.mjs`), registered by `server.mjs` through `tools/index.mjs`. The server validates every result against the strict output schema and enforces a raw argument-key allowlist for every tool.
- **Dictionary.** Strings live in `i18n/en/<namespace>.mjs`, one file per workstream.
- **Contracts.** They are owned by the lead. Workstreams may add `.describe()` texts; shape changes are requested, not made.

### Data layout (`~/.agent-workspace`, overridable with `AGENT_WORKSPACE_ROOT`)

```
config/workspace.json                 registry, policies, profiles, preferences (0600)
data/projects/<p>/events/             agent events (ADR-004)
data/projects/<p>/tasks/<T-…>.json    one file per task, atomic rewrites (0600)
data/projects/<p>/tasks/runs/<T-…>/   bounded provider output and metadata
data/projects/<p>/memory/             memory records, proposals, audit log
data/runtime/                         scheduler slots and locks (per process ownership)
```

Directories are 0700, and symbolic links are refused below the root, as in ADR-004.

### Execution model

- **Claude Code.** `claude -p` runs in the project's primary root, with fixed arguments and no shell:
  - `--output-format json`, `--json-schema` (result schema), `--session-id <uuid>`;
  - `--model` from the profile, `--max-turns`, `--max-budget-usd`;
  - `--strict-mcp-config` (no MCP servers, so the workspace never calls itself);
  - `--tools Read,Glob,Grep[,Agent]` for read-only tasks;
  - `--disallowedTools` for everything with side effects;
  - a session-scoped hook settings file, so launched sessions are observed (ADR-004) even without permanent hooks.

  Write tasks add `Edit,Write` only when the project policy allows it and the owner approved the task. Bash is never enabled.
- **Codex.** `codex exec` runs with stdin closed, with `-s read-only`, `-C <primary root>`, `--skip-git-repo-check`, `--ephemeral`, `--output-schema` and `-o`. It runs only when the project's policy enables Codex and data sharing.
- **Scheduler.** Each project has its own concurrency limit (policy `maxConcurrent`) and there is a global cap. Dependencies must reach `completed`; a failed dependency fails the dependent task. Priorities order the queue. Timeouts escalate SIGTERM then SIGKILL. Budget and turn limits are enforced by the provider flags.
- **Recovery.** Task files are the source of truth. A task left `running` by a process that no longer exists becomes `interrupted`. Several MCP server processes coordinate through lock files.
- **Results.** Results are structured (summary, findings, evidence). Evidence paths are checked to exist inside the project root, and results are bounded. Provider output is untrusted data.

### Approvals and policy

| Action | Who can trigger | Additional gate |
|---|---|---|
| Create and cancel read-only tasks; read state, knowledge, memory and integrations; propose memory | Model or panel | Project policy `readOnlyTasks`; provider enabled for the project |
| Approve or reject tasks; edit memory; save to a vault; refresh a graph; change settings; export and import | Panel only (app-only tools) | Explicit confirmation in the panel |
| Enable write tasks; enable a provider or data sharing | Local admin CLI only | Not reachable through MCP |

App-only visibility is enforced by the host. The local policy layer means that a host that failed to enforce it still could not widen what agents may do.

### Providers

The adapters share one interface: `detect`, `capabilities`, `submit`, `status`, `cancel` and `result`. States are truthful (`shared/integrations-contract.mjs`):

- **Claude Code and Codex:** execution and review through their CLIs.
- **TRAE:** observation through the shared hook protocol and handoff packages; no control of TRAE sessions, no patching.
- **ChatGPT:** handoff packages, Markdown files the owner can paste. No API adapter is enabled without explicitly configured credentials. Subscriptions are never assumed to include API access, and cookies or app tokens are never read.

### Knowledge and memory

- **Graphify.** `graphify-out/graph.json` (NetworkX node-link) is read in Node with a size bound and queried in memory. Refresh runs `graphify update <root>` only through the panel, for projects that enable it.
- **Vaults.** Plain Markdown folders, compatible with Obsidian without requiring it, indexed with bounds. Approved documents are written into a configured folder, never overwriting a file.
- **Memory.** Approved records with provenance, kept per project. Context packages are assembled from approved records only and reach a provider only when a task or handoff includes them.

## Consequences

- One coherent read-and-coordinate product.
- Write capabilities stay opt-in per project and per task.
- External providers receive project data only by explicit local policy.
- Everything new is testable with fixtures and stub CLIs. Live provider tests run only in isolated scratch projects with tight budgets.
