# Provider capability matrix (v1.0)

What each integration can do on your Mac, how it is used, and what was verified during development. The panel's Integrations section and `workspace_integrations` report the live state; this document records the design and the evidence.

## States

| State | Meaning |
|---|---|
| Available | Installed and usable, not specifically configured |
| Configured | Enabled for at least one project by local policy |
| Connected | Verified working on this machine (successful run or reported login) |
| Limited | Only part of the integration is supported, and the panel says which part |
| Unavailable | Not installed or not supported here |
| Requires authorization | Installed but needs a login, a key or an owner decision |

## Matrix

| Provider | Version seen | Execute tasks | Independent review | Observe sessions | Handoff | Cancel | Structured output | State verified during development |
|---|---|---|---|---|---|---|---|---|
| Claude Code (CLI) | 2.1.346 | Yes | Yes | Yes (hooks; launched tasks always) | — | Yes | Yes (`--json-schema`) | Connected: live task runs |
| Codex (CLI) | 0.174.0 | Read-only only | Yes | No | Yes | Yes | Yes (`--output-schema`) | Connected: login reported (`codex login status`), live review runs |
| TRAE | 3.6.24 (app; bundles Claude Code 2.1.283) | No | No | Yes, through the shared hook protocol when user-level hooks are registered | Yes | No | — | Limited (observe and handoff) |
| ChatGPT | — | No | No | No | Yes (Markdown package to paste) | No | — | Limited (handoff only) |
| Graphify | 0.9.69 | — | — | — | — | — | — | Configured: graphs read in Node; refresh of existing graphs through `graphify update` |
| Obsidian-compatible vaults | App not installed | — | — | — | — | — | — | Configured or limited: plain Markdown folders work without the app |

## How each provider is used

### Claude Code
- **Command.** `claude -p` runs in the project's primary root with a fixed argument array and no shell. The environment is minimal and stdin is closed.
- **Flags.** `--output-format json`, `--json-schema` (the result schema), `--session-id`, `--model` from the agent profile, `--max-turns`, `--max-budget-usd`, `--strict-mcp-config`, `--restricted` (user and project settings ignored) and `--permission-prompts none`.
- **Session observation.** A session-scoped hook settings file points at the release's own collector, so the launched session and its subagents are observed (ADR-004) without permanent hooks.
- **Tools.** Read-only tasks get `Read`, `Glob` and `Grep`, plus `Agent` for coordinator profiles. Write tasks add `Edit` and `Write` only after both the local policy and a per-task approval. Bash is never available.
- **Account.** Runs under the owner's existing Claude login. No credentials are read or stored by the workspace.

### Codex
- **Command.** `codex exec -s read-only -C <root> --skip-git-repo-check --ephemeral --ignore-user-config --output-schema <file> -o <file> -c approval_policy="never"`, with stdin closed and a timeout.
- **Gate.** It runs only when the project's local policy enables Codex and data sharing (`npm run admin -- policy set … --codex on --codex-data-sharing on --confirm <id>`). The project's code and the task are then sent to OpenAI under the owner's Codex login.
- **Default for reviews.** Review tasks default to Codex where it is allowed, and fall back to Claude Code elsewhere.
- **Limits.** Codex reports no cost and has no turn limit; the timeout bounds it.

### TRAE
- **Detection.** The app's presence and version are checked.
- **Observation.** Sessions of TRAE's bundled Claude Code are observed only through user-level hooks, if the owner registers them.
- **Not done.** No control of TRAE sessions, no patching, no launching.

### ChatGPT
- **Baseline.** Handoff packages (`workspace_handoff`, Reports section): a Markdown file with the approved project memory and the task results the owner selected, to paste into a ChatGPT conversation.
- **No API.** No API adapter is enabled. A ChatGPT subscription is not assumed to include API access, new paid credentials are not authorized, and browser cookies or app tokens are never read. An API adapter would need an explicitly configured key and owner approval.

### Graphify
- **Read path.** `graphify-out/graph.json` (NetworkX node-link) is read in Node with a 64 MiB bound and queried in memory: summary, search, node, path, dependencies, dependents, hubs and communities.
- **Refresh.** From the panel, for an existing graph only, it runs `graphify update <root>` with an environment allowlist that removes API keys. This is local AST extraction and clustering, without an LLM. It refuses to shrink a graph and backs up curated labels.
- **First build.** The first graph of a project is built by the owner.

### Obsidian-compatible vaults
- **Configuration.** A vault is a Markdown folder configured per project (`npm run admin -- vault set …`).
- **Read path.** It is indexed with bounds: frontmatter, tags, wikilinks and backlinks.
- **Writes.** Approved documents are saved into the `Agent Workspace` folder, never overwriting a file.
- **App.** Obsidian itself is optional; the workspace never starts or controls it.

## Evidence

- `probe/e2e/command-center-e2e.mjs` runs the live end-to-end check against a synthetic project with the real CLIs:
  - a Claude Code analysis with an observed Explore subagent and verified evidence;
  - an independent Codex review;
  - a report, a vault save, memory approval and a handoff;
  - recovery after a restart.
- `probe/agent-events/engine-lab.mjs` checks agent observation through the release's hook groups and collector in an isolated lab.
- The versions in the matrix are the ones these checks ran against. Run results are not published; the automated suite replays sanitized traces (`test/fixtures/evidence/`).
