# Security and privacy model

Agent Workspace runs locally, inside Claude Desktop, as an MCP server with an MCP Apps panel. This document states what it can do, what it cannot do, and which boundaries protect the owner's projects and data. Design records: ADR-002 (protocol hardening), ADR-003 (deployment), ADR-004 (agent events), ADR-005 (command center).

## Trust boundaries

| Boundary | Protection |
|---|---|
| Model ↔ MCP server | Strict input schemas and a raw argument-key allowlist for every tool; ids validated against the registry; strict output schemas (fail closed); sanitized error messages. No tool accepts a command or a shell string. Model-visible tools accept no filesystem path, except vault-relative note paths, which resolve only to notes already in the vault index. Project roots and vault folders come only from the owner (app-only settings with validation, or the admin CLI) |
| Model ↔ owner decisions | Approvals and configuration changes are app-only tools that only the panel can call (host-enforced `_meta.ui.visibility: ["app"]`). Capability-widening policies change only through the local admin CLI |
| Workspace ↔ agents it launches | Fixed provider argument arrays; no shell; least-privilege tool sets; read-only by default; no Bash; `--strict-mcp-config`; time, budget and turn limits; stdin closed |
| Workspace ↔ project files | Canonical roots below the home directory; symbolic links are not followed; bounded reads; evidence paths are checked inside the root; graph and vault content is untrusted data |
| Projects ↔ each other | One project per call; per-project data directories, keys, tasks and memory. Roots may not overlap; a root that becomes a symbolic link, or two projects that resolve to the same directory, make the affected projects unusable until fixed, so nothing runs in the wrong project |
| Workspace ↔ external providers | Project data reaches Codex only when the project's local policy enables both the provider and data sharing. ChatGPT is handoff-only: files the owner pastes. Nothing reads cookies, tokens or credentials |

## What is stored

| Data | Location | Content |
|---|---|---|
| Configuration | `~/.agent-workspace/config/workspace.json` (0600) | Projects with roots relative to home, policies, profiles, preferences |
| Agent events | `data/projects/<p>/events/` (0600) | Allowlisted lifecycle metadata with keyed pseudonyms (ADR-004). No prompts, outputs, paths or raw ids |
| Tasks | `data/projects/<p>/tasks/` (0600) | The task contract, including the instructions the user gave; provider results bounded and schema-validated; usage; the analyzed revision (commit and branch name, read from the root's Git metadata without running git). Raw session ids are pseudonymized |
| Memory | `data/projects/<p>/memory/` (0600) | Only records the owner approved; an audit log without content |
| Vault documents | The configured vault folder | Only documents the owner saved explicitly, never overwriting |

Transcripts are never read. Hook telemetry and task content are separate stores.

## Execution permissions

| Task access | Requires | Tools available to the agent |
|---|---|---|
| Read-only (default) | Project policy `readOnlyTasks` (default on) and the provider enabled | Claude Code: `Read`, `Glob`, `Grep` (and `Agent` for subagents). Codex: sandbox `read-only` |
| Write | Project policy `writeTasks` (default off; admin CLI only) **and** an owner approval in the panel | Adds `Edit` and `Write` only. Bash is never available |

## External providers

- **Claude Code** runs under the owner's own Claude account, the same way the owner uses it in those projects.
- **Codex** sends the task and the repository files it reads to OpenAI. It is disabled per project until the owner enables it with the admin CLI (`policy set --codex on --codex-data-sharing on`).
- **ChatGPT, TRAE and others** receive only the handoff files the owner chooses to share.

## User-level hooks

A user-level hook runs in every Claude Code session of the user, including TRAE's bundled CLI. It receives each session's payload before the collector discards payloads outside approved projects. Installing one requires `--approve-user-hooks` and the owner's decision (`docs/DEPLOYMENT.md`).

## Redaction

Text that leaves the workspace towards the model or a file is masked on a best-effort basis (`shared/redact.mjs`):
- **Where:** provider results, graph ids and labels, vault notes, memory proposals, context packages, handoffs and exported profile instructions.
- **What:** well-known credential formats, key=value secrets, private keys, credentials in URLs, UUIDs (session ids) and home paths.

A secret in an unknown format can still pass. Owner-approved memory records are stored as written, and masked only when they leave.

## Panel calls without confirmation

The panel reads its own configuration (`workspace_settings`, app-only) at start-up, to apply the theme, the refresh interval and the default project. Reads change nothing, so they need no confirmation. Every state-changing app-only call follows an explicit confirmation dialog.

## Residual risks (accepted, documented)

- App-only visibility is enforced by the host. If a host exposed app-only tools to the model, the model could approve read-only work or edit memory. Write execution and data sharing would still need the local CLI policy.
- Same-user processes can race file checks below `~/.agent-workspace` (check-then-use). Node has no `openat`. The directory is private (0700).
- Agents launched for a task read project files. A prompt injection in those files could steer a read-only analysis. Results are treated as untrusted data, and write access needs both the local policy and a per-task approval.
- Asynchronous hooks can lose events emitted immediately before a process exits (ADR-004).
