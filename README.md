![Agent Workspace — The Engineering Command Center. Orchestrate agents. Connect knowledge. Build with intelligence.](docs/assets/branding/hero-dark.png)

<h1 align="center">Agent Workspace</h1>

<p align="center"><strong>The Engineering Command Center</strong> — a local-first command center inside Claude Desktop that turns the conversation into an engineering coordinator: structured tasks run by Claude Code and Codex, a verified view of every agent, your code graph and notes at hand, and project memory that only you approve.</p>

<p align="center">
  <img alt="Release 1.0.0" src="https://img.shields.io/badge/release-1.0.0-6E7681?style=flat-square&labelColor=2B2F36">
  <img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-6E7681?style=flat-square&labelColor=2B2F36&logo=nodedotjs&logoColor=C9D1D9">
  <img alt="MCP Apps" src="https://img.shields.io/badge/MCP-Apps-6E7681?style=flat-square&labelColor=2B2F36">
  <img alt="macOS and Claude Desktop" src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Claude%20Desktop-6E7681?style=flat-square&labelColor=2B2F36">
  <img alt="445 automated tests" src="https://img.shields.io/badge/tests-445-6E7681?style=flat-square&labelColor=2B2F36">
  <img alt="Apache-2.0 license" src="https://img.shields.io/badge/license-Apache--2.0-6E7681?style=flat-square&labelColor=2B2F36">
</p>

<p align="center">
  <a href="docs/USER-GUIDE.md">User guide</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/SHOWCASE.md">Showcase</a> ·
  <a href="docs/ADR-005-command-center.md">Architecture</a> ·
  <a href="docs/SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<br>

<p align="center">
  <a href="docs/SHOWCASE.md#agents"><img src="docs/assets/screenshots/agents.png" width="880" alt="The Agents section of Agent Workspace inside Claude Desktop: a session, its main thread and two Explore subagents with verified parents, observed states and background mode, above the Claude Code session list."></a>
</p>
<p align="center"><sub>The Agents section, running inside Claude Desktop during the v1.0 host acceptance. The screenshots are real captures with project names redacted, except one clearly labelled synthetic example; see <a href="docs/SHOWCASE.md">the showcase</a>.</sub></p>

<br>

## What it is

Agent Workspace is an MCP server with an MCP Apps panel. You keep working in the normal Claude Desktop conversation; the panel shows what is happening and is the only place where sensitive actions are approved.

For one explicitly selected project at a time, from the conversation you can:

- **Coordinate engineering work.** Structured tasks run by Claude Code, or reviewed independently by Codex, read-only by default, with evidence-backed results and consolidated reports.
- **Watch the real agent hierarchy.** Agents, subagents, verified parents and lifecycle states, including the sessions your tasks launch.
- **Consult project knowledge.** Graphify code graphs and Obsidian-compatible Markdown vaults.
- **Keep approved project memory**, and hand context over to ChatGPT, Codex, TRAE or another Claude as a Markdown package.
- **Manage projects**, agent profiles, preferences and portable workspace templates.

It is not an autonomous agent, a cloud service or a replacement for Claude Code: it runs on your Mac, spawns the CLIs you already have with fixed arguments, and never reads a transcript.

## Key features

| | |
|---|---|
| **Tasks with least privilege** | `claude -p` with `Read`, `Glob` and `Grep` only, no shell, strict MCP config, limits on turns, budget and time. Write access needs a local policy and a per-task approval. |
| **Evidence, not claims** | Results follow a JSON schema; every finding cites a file and lines, verified inside the project root without opening files; the analyzed commit is recorded. |
| **A hierarchy you can trust** | A parent is shown only when an `Agent`/`Task` tool result names the child. Membership-only and unknown parents are labelled as such; inferred states are marked inferred. |
| **Knowledge in context** | Bounded views of a Graphify graph (search, hubs, communities, paths, dependencies) drawn in the panel; vault search, backlinks and saves that never overwrite. |
| **Memory you approve** | The model proposes; you approve in the panel. Records carry provenance and retention; context packages are bounded and traceable to their sources. |
| **Truthful integrations** | Nothing is shown as connected without evidence. TRAE and ChatGPT are observation and handoff only, by design. |
| **Nine sections, one panel** | Overview, Agents, Tasks, Activity, Knowledge, Memory, Reports, Integrations, Settings. Responsive, keyboard-accessible, light and dark. |

## Engineering workflow

<p align="center"><img src="docs/assets/architecture/engineering-workflow.svg" width="100%" alt="Six-step workflow: ask in the conversation; a structured read-only task is created; the scheduler orders it by priority and dependencies within concurrency caps; a provider runs it with fixed arguments while hooks observe the session; the result is schema-validated with verified evidence and the analyzed commit; the owner consolidates reports and approves memory, vault saves, write tasks and handoffs in the panel."></p>

```mermaid
sequenceDiagram
  actor Owner
  participant Chat as Conversation
  participant AW as Agent Workspace
  participant CLI as Claude Code CLI
  Owner->>Chat: Analyze X in project P and report with evidence
  Chat->>AW: workspace_task_create (read-only)
  AW->>CLI: claude -p, fixed tools, turn and budget limits
  CLI-->>AW: JSON result validated against the schema
  AW->>AW: verify evidence in the root, record the commit, redact
  Chat->>AW: workspace_report
  Owner->>AW: approve memory or save to the vault, in the panel
```

Task states: `awaiting-approval`, `queued`, `blocked`, `running`, `completed`, `failed`, `cancelled`, `rejected`, `interrupted`. Priorities, dependencies, per-project and global concurrency caps, cross-process claims, timeouts and recovery after a restart are handled by the scheduler.

## Agent hierarchy and orchestration

<p align="center"><img src="docs/assets/architecture/agent-lifecycle.svg" width="100%" alt="Agent event engine: ten Claude Code hook events; a collector that filters to configured projects, keeps allowlisted metadata with keyed pseudonyms and appends JSONL; a projection where a parent is verified only from an Agent or Task tool result, with membership-only and unknown parents and observed versus inferred states; the reader behind the Agents and Activity sections. Below, the real tree shape from the host acceptance."></p>

- Ten hook events are collected asynchronously: session start and end, subagent start and stop, tool use, turn stops and interrupts.
- Prompts, outputs, paths and environment never leave the session; identifiers become keyed pseudonyms, and the panel shows display handles.
- Ordering, timing, names and process ids are never used as evidence of parenthood.
- Sessions launched by workspace tasks are observed through task-scoped hooks; your own sessions are observed once the user-level hook is installed.

## Architecture

<p align="center"><img src="docs/assets/architecture/system-architecture.svg" width="100%" alt="System architecture: Claude Desktop with the conversation and the MCP Apps panel; the Agent Workspace server over stdio MCP with 25 tools, task orchestration, the agent event engine, knowledge, project memory, and the registry with policies; providers Claude Code CLI and Codex CLI with fixed arguments, TRAE observed and handoff only, ChatGPT handoff only; local state under the workspace folder and project roots; development, staging and production environments."></p>

```mermaid
flowchart LR
  subgraph desktop["Claude Desktop"]
    chat["Conversation"]
    panel["MCP Apps panel"]
  end
  subgraph server["Agent Workspace server · Node 22 · stdio MCP"]
    model["17 model-visible tools"]
    app["8 app-only tools"]
    core["Tasks · Agents · Knowledge · Memory · Registry"]
  end
  chat --> model --> core
  panel --> model
  panel -- "owner approves" --> app --> core
  core --> claude["Claude Code CLI"]
  core --> codex["Codex CLI"]
  core -. "handoff only" .-> chatgpt["ChatGPT"]
  core -. "observe · handoff" .-> trae["TRAE"]
```

- **Server.** `@modelcontextprotocol/server` 2.5.0 and `ext-apps` 2.0.4, Node 22, stdio. Every tool has a strict input schema with a raw argument-key allowlist and a strict output schema that fails closed. No tool accepts commands or shell strings; model-visible tools accept no filesystem paths.
- **Panel.** One HTML bundle (588 KiB) built with esbuild and served as an MCP Apps resource. Sidebar above 900 px, tabs below; `color-scheme` tokens follow the host theme; WAI-ARIA tree, tablist and listbox patterns with roving focus.
- **State.** `~/.agent-workspace`: the registry (`config/workspace.json`), agent events, tasks and memory, per project, mode 0600. Project roots are only read, and written only on approval.
- **Environments.** Claude Desktop never runs the development tree. `deploy/cli.mjs` stages and promotes verified, immutable releases (`~/.agent-workspace/{staging,production}/<commit>`), with rollback and configuration backups.

Design records: [ADR-005](docs/ADR-005-command-center.md) (command center), [ADR-004](docs/ADR-004-agent-event-engine.md) (agent events), [ADR-003](docs/ADR-003-deployment-environments.md) (environments), [ADR-002](docs/ADR-002-sdk-migration.md) (SDK).

## Provider integrations

| Provider | Role | How | State shown |
|---|---|---|---|
| **Claude Code** | Executes analysis, research, review and implementation tasks | `claude -p` with `--tools Read,Glob,Grep`, `--strict-mcp-config`, `--permission-prompts none`, `--json-schema`, `--max-turns`, `--max-budget-usd`, task-scoped hooks | `available` when the CLI is found; `connected` after a verified run |
| **Codex** | Independent read-only reviews | `codex exec -s read-only --ephemeral --ignore-user-config --output-schema`, only where the project policy enables Codex and data sharing | `connected` when logged in; `requires-authorization` otherwise |
| **TRAE** | Observation and handoff | Its bundled Claude Code CLI is observed through the same hooks; handoff packages | `limited` |
| **ChatGPT** | Handoff only | Markdown packages you copy or download; no API, no login, no cookies | `limited` |
| **Graphify** | Knowledge | Reads `graphify-out/graph.json`; refreshes existing graphs with `graphify update`, without an LLM | `available` / `unavailable` |
| **Obsidian** | Knowledge | Plain Markdown folders; the application is neither required nor controlled | `limited` |

Capabilities and evidence per provider: [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Knowledge engine

- **Graphs.** Loads a NetworkX node-link `graph.json` with bounds (64 MiB, no symbolic links), reports freshness, and answers `summary`, `search`, `node`, `path`, `dependencies`, `dependents`, `hubs` and `community` views, each bounded to 200 nodes and 400 edges. The panel draws the subgraph with pan, zoom and keyboard navigation.
- **Vaults.** Any Markdown folder: index, search, notes, `[[wikilinks]]` and backlinks, tags. Saves go to a write folder as new dated files and never overwrite.
- **Refresh** runs only from the panel, with a fixed command, an environment allowlist and a five-minute timeout.

## Persistent project memory

- Only records you approved exist: objectives, decisions, requirements, summaries, reviews, issues, research, references.
- The model can **propose**; approval, edits and archiving are app-only. Every operation is audited without its content.
- Duplicates are detected; retention defaults to 365 days; ephemeral summaries expire.
- **Context packages** (24 KB by default, 64 KB at most) feed tasks and handoffs and list every source record.

## Security and human approval

> [!IMPORTANT]
> The conversation cannot approve anything. Write tasks, memory edits, vault saves, graph refreshes, settings and imports go through eight app-only tools that only the panel can call. Policies that widen what agents may do change only through the local admin CLI.

| Boundary | Enforcement |
|---|---|
| Tool inputs and outputs | Strict schemas, raw key allowlist, outputs re-validated and failing closed |
| Provider processes | Fixed argument arrays, no shell, no Bash, stdin closed, turn, budget and time limits |
| Project files | Canonical roots under home, no symbolic links, bounded reads, evidence verified without opening files |
| Isolation | One project per call; per-project events, keys, tasks and memory |
| Data leaving the workspace | Secrets, tokens and machine paths redacted (best effort); transcripts never read |
| External providers | Codex only with policy and data sharing on; ChatGPT handoff only; no cookies or tokens read |

Residual risks are listed in [docs/SECURITY.md](docs/SECURITY.md).

## Quick start

Requirements: macOS with Claude Desktop (MCP Apps), Node.js 22 (22.22.2 or later), the Claude Code CLI at `~/.local/bin/claude` and logged in. Optional: Codex CLI, Graphify, a Markdown vault.

```sh
git clone https://github.com/fabriirguez/Agent-Workspace.git && cd Agent-Workspace
npm ci && npm test                       # pinned dependencies; 445 tests with stub CLIs and synthetic projects
```

Quit Claude Desktop, then stage and promote a verified release of this checkout:

```sh
REL="$(git rev-parse HEAD)"
node deploy/cli.mjs stage   --commit "$REL" --node "$(command -v node)"
node deploy/cli.mjs promote --commit "$REL" --node "$(command -v node)"
```

Register your first project, a folder under your home directory. No project is built in; the panel's Overview offers **Add a project** too.

```sh
npm run admin -- projects add --id my-app --label "My App" --root Projects/my-app
```

Open Claude Desktop, allow the Agent Workspace tools in Settings → Connectors → Permissions, and ask **"Open Agent Workspace"**. The panel renders inline in the chat. Full procedure: [docs/INSTALL.md](docs/INSTALL.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Performance and verified engineering metrics

| Measure | Result | How |
|---|---|---|
| Server start to `initialize` | 152 ms (25 tools, 75 MiB RSS) | `bench/server-startup.mjs`, median of 7 runs |
| Panel bundle | 588 KiB, one file, no external requests | `build.mjs` |
| Graph of 20 000 nodes and 60 000 links | parsed in 74 ms; queries ≤ 3.3 ms | `bench/v1-bench.mjs` |
| Vault of 2 000 notes | indexed in 171 ms; search 7 ms | `bench/v1-bench.mjs` |
| Memory of 5 000 records | search 47 ms; 24 KB context in 69 ms | `bench/v1-bench.mjs` |
| Automated suite | 445 tests, macOS and Ubuntu, Node 22.22.2 and 22.x | `npm test`, GitHub Actions |
| Live end-to-end run | Claude Code analysis in 21 s for USD 0.006 (Haiku); Codex review in 29 s | `probe/e2e/command-center-e2e.mjs`, synthetic project |
| Host acceptance | v0.2.0 and v1.0 accepted in Claude Desktop before release | the release check in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#release-check) |

## Roadmap

| Milestone | Scope |
|---|---|
| v0.1.x | Foundation: official MCP SDK v2 and MCP Apps, English dictionary, separate environments |
| v0.2.0 | Agent event engine, verified hierarchy, Agent Explorer |
| v0.3 – v0.9 | Task orchestration, Graphify and vaults, provider adapters, project memory, registry and customization, portability, performance |
| **v1.0.0** | **Engineering Command Center**: the nine-section panel, released after host acceptance |

Candidates after v1.0 are listed in [docs/ROADMAP.md](docs/ROADMAP.md); none is committed.

## Technical documentation

| Document | Content |
|---|---|
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md) | Daily use, sections, approvals, troubleshooting |
| [docs/INSTALL.md](docs/INSTALL.md) | Installation, configuration, sharing a workspace template |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Staging, promotion, upgrades, rollback, hook activation |
| [docs/SECURITY.md](docs/SECURITY.md) | Trust boundaries, stored data, execution permissions, residual risks |
| [docs/PROVIDERS.md](docs/PROVIDERS.md) | Provider capability matrix and evidence |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | Limitations, optional integrations, technical debt |
| [docs/SHOWCASE.md](docs/SHOWCASE.md) | Screenshots of every section |
| [docs/ADR-005-command-center.md](docs/ADR-005-command-center.md) | Architecture of the command center (ADR-001 to ADR-004 for the earlier layers) |
| [docs/README.md](docs/README.md) | Index of every document, including research notes |

Development: `npm ci` builds the bundle, `npm test` runs the suite in temporary directories, `npm run admin -- help` is the local administration CLI. Runtime dependencies are four, pinned: `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/client` 2.5.0, `@modelcontextprotocol/ext-apps` 2.0.4, `zod` 4.6.7.

## Known limitations

- Agents and Activity show the last 24 hours; the tools accept up to 14 days.
- Tasks run in a project's first root; the panel shows one project at a time.
- A profile without a model uses the Claude Code default model, which costs more than a small model; set one per profile.
- Graph views are bounded to 200 nodes and 400 edges; a first graph build is a manual Graphify run.
- After each deployment, Claude Desktop's per-tool connector permissions must allow the tools; a blocked tool is hidden from the model.
- Redaction is best effort; Codex runs have a timeout but no budget or turn limit.

The complete list, with technical debt: [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Contributing and security

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## Author

**Fabricio Andree Rodríguez** — [@fabriirguez](https://github.com/fabriirguez). Built with Claude Code; independent reviews by Codex.

## License, name and disclaimer

Copyright © 2026 Fabricio Andree Rodríguez Laura.

- **Licensed under Apache-2.0:** the Agent Workspace software in this repository — its source code, tests, build and deployment tools, documentation, diagrams and screenshots — under the [Apache License 2.0](LICENSE) ([NOTICE](NOTICE)).
- **Not licensed, all rights reserved:** the Agent Workspace name, logo and visual identity, including every file in `docs/assets/branding/` ([COPYRIGHT.md](docs/assets/branding/COPYRIGHT.md), [TRADEMARKS.md](TRADEMARKS.md)).
- **Third-party components** keep their own licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

Agent Workspace is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, TRAE, Obsidian, Graphify or any other company or project it integrates with. Claude, Claude Code, Claude Desktop, Codex, ChatGPT, TRAE, Obsidian and Graphify are names of their respective owners and are used only to describe compatibility.
