# Changelog

All notable changes to Agent Workspace are documented here. The format follows Keep a Changelog; versions follow SemVer.

## [1.0.0] — Engineering Command Center (public edition)

First public release. It is the v1.0.0 Engineering Command Center, prepared for anyone to install: no project is built in, and every example uses synthetic projects.

- **Capabilities.**
  - Structured, evidence-backed tasks run by Claude Code, read-only by default.
  - Optional independent Codex reviews.
  - The real agent hierarchy, including the sessions that tasks launch.
  - Graphify code graphs and Markdown vaults.
  - Approved project memory, reports and handoff packages.
  - A project registry with policies and profiles, and portable workspace templates.
  - A nine-section panel inside Claude Desktop, where every sensitive action is approved.
- **First run.** No project is built in. Until one is registered, the Overview explains how (Settings → Add a project, or `npm run admin -- projects add`), the conversation's tools answer "No project is registered yet", and `projects list` says the same. The first active project is the default until another is chosen.
- **Fixed.**
  - A change to one preference (for example the theme) no longer resets the others to their defaults: preference changes use a schema without defaults (`PreferencesPatch`). Bundles that carry no default project import cleanly.
  - The panel no longer depends on a built-in default project: before the registry is read it uses the projects `workspace_info` reports; a Refresh without a project reads the registry again (so a project registered with the admin CLI appears without reopening the panel) and never overrides a project chosen meanwhile; a host call without a project shows the server's default project instead of reporting a mismatch.
- **License.** The software is licensed under Apache-2.0. The name, logo and visual identity (`docs/assets/branding/`) are reserved (`docs/assets/branding/COPYRIGHT.md`, `TRADEMARKS.md`).
- **Tests.** The suite registers synthetic sample projects in a temporary workspace root (`test/fixtures/sample-projects.mjs`, `test/setup.mjs`).
- **Limitations, optional integrations and technical debt:** `docs/LIMITATIONS.md`.

The entries below are the development history of v1.0.0.

## [1.0.0-rc.2] — Engineering Command Center (release candidate)

Fixes the findings of the host acceptance of rc.1 in Claude Desktop.

### Fixed
- **Agents.** Sessions launched by a workspace task carry "Launched by Agent Workspace" and a link that opens the task. The CLI session list is numbered as "Open session N" so it is not confused with recorded sessions, and an unknown session kind is no longer shown.
- **Knowledge.**
  - The hubs and search views return the edges among their nodes.
  - Bounded views give every node an edge to the view before adding others, so no connected node is drawn as isolated.
  - The view title says when a view is bounded.
  - Labels are drawn above all nodes.
- **Opening the panel.** The server instructions and the Monitor description say that the panel renders inline in the conversation and that Monitor is the tool to call when the user asks to open or show Agent Workspace.
- **Tool titles.** Every tool title starts with "Agent Workspace ·", which disambiguates them in Claude Desktop's permission list.

### Added
- **Analyzed revision.** Each task records the commit checked out in the project root when it starts, read from the Git metadata without running git (`workspace/revision.mjs`). The task detail and reports show it. Tasks recorded earlier show "not recorded".
- **Activity.** "How to read the timeline" explains the events and markers.

### Changed
- **Reports.** Tables wrap and scroll on narrow panels. When the clipboard is blocked, the text to copy is collapsed until it is opened, then selected; the manual fallback is kept.

## [1.0.0-rc.1] — Engineering Command Center (release candidate, superseded by rc.2)

Integrates roadmap milestones v0.3 to v0.9 as one program on top of v0.2.0.

### Added
- **Task orchestration (v0.3).**
  - A persistent task store and scheduler: priorities, dependencies, concurrency per project plus a global cap, cancellation, timeouts, cross-process claims, and recovery of interrupted tasks.
  - Structured, evidence-backed results and consolidated reports.
  - MCP tools: `workspace_task_create`, `workspace_tasks`, `workspace_task_detail`, `workspace_task_cancel`, `workspace_report`, and the app-only `workspace_task_decide`.
- **Providers (v0.5).** Claude Code and Codex adapters through their CLIs, with fixed arguments and no shell, read-only by default.
  - Launched Claude sessions are observed through task-scoped hooks.
  - Write tasks need both the local policy and a per-task approval. Codex needs the local policy for the provider and for data sharing.
  - TRAE and ChatGPT are handoff and observation only.
  - `workspace_integrations` reports truthful states.
- **Knowledge (v0.4).** Graphify graph loading and queries (summary, search, node, path, dependencies, dependents, hubs, communities), freshness, and a no-LLM refresh of existing graphs. Obsidian-compatible vaults with an index, search, notes, links and backlinks, and approved saves that never overwrite.
- **Project memory (v0.6).** Approved records with provenance, retention, deduplication and an audit log; model proposals that the user approves; bounded context packages; handoff packages.
- **Projects and customization (v0.7).** A validated project registry (`~/.agent-workspace/config/workspace.json`, fails closed), policies, agent profiles and preferences. A local admin CLI (`npm run admin`) is the only way to widen policies.
- **Portability (v0.8).** Versioned workspace bundles (profiles, preferences, project templates; memory only on request) with strict import validation and a dry run.
- **Interface.** Nine sections: Overview, Agents, Tasks, Activity, Knowledge, Memory, Reports, Integrations, Settings.
  - Layout: a responsive sidebar, light and dark themes, accessible navigation.
  - Confirmation dialogs for every change; an interactive SVG knowledge graph; safe Markdown rendering; controlled polling.
- **Performance (v0.9).**
  - The UI bundle shrank from 761 to 581 KiB because unused zod locales are no longer included.
  - New benchmarks: `bench/server-startup.mjs` and `bench/v1-bench.mjs`.
- **Live end-to-end demonstration.** `probe/e2e/command-center-e2e.mjs` exercises every step against a synthetic project.
- **Documentation.** `docs/ADR-005-command-center.md`, `USER-GUIDE.md`, `INSTALL.md`, `SECURITY.md` and `PROVIDERS.md`.

### Changed
- **Projects.** They come from the registry. Sessions in subdirectories of a project root count for that project.
- **Capabilities.** `workspace_info` now reports task delegation (read-only by default; writes need approval) and the new capability flags. The server instructions describe the coordination workflow.
- **Agent hierarchy.** It marks sessions launched by workspace tasks.
- **Hooks.** Generated hooks pass the registry to the collector (`--config`).
- **Agent mode.** It comes from the launch result (`async_launched` is background, `completed` is foreground) and falls back to the request's `run_in_background`. Launches that did not set the flag showed "Mode unknown" during the v0.2.0 host acceptance.

## [0.2.0] — Agent Hierarchy Engine

### Added
- **Event engine (`events/`, ADR-004 accepted and implemented).**
  - **Collector.** An asynchronous Claude Code hook collector. It is silent, always exits 0, and bounds its input (4 MiB) and run time (8 s).
  - **Privacy filtering.** The collector drops events outside the configured project roots before creating anything. It keeps only allowlisted lifecycle metadata, with keyed pseudonyms from a per-project key.
  - **Storage.** Append-only daily JSONL logs (mode 0600, single `O_APPEND` writes) with 14-day retention.
  - **Read model.** An incremental, bounded store that tolerates partial, malformed, rewritten and deleted files and rebuilds on demand.
  - **Projection.** Verified parents come only from `Agent`/`Task` results. Conflicts become unknown. Duplicates and out-of-order delivery are tolerated. The projection also tracks runs, resumptions, ambiguous starts and labelled inferred interruptions. Liveness comes from `claude agents --json --all`.
- **Read-only MCP tools.** `workspace_agents` and `workspace_agent_detail` share a strict contract (`shared/agents-contract.mjs`). Responses carry display handles, ordinal labels, provenance, observed or inferred states, bounds and truncation flags, and version metadata.
- **Agent Explorer.** Overview, Agents, Sessions, Activity, Knowledge and Reports tabs. It includes an agent tree with provenance and inferred markers, a detail panel, search and filters, and a lifecycle timeline. Automatic refresh is controlled: single flight, visibility-aware, with backoff and teardown cleanup.
- **Hook configuration (`deploy/hooks.mjs`).** Session-scoped settings files for a first host test. A reversible, ledger-recorded and drift-checked user-level registration on an explicitly named settings file, behind `--approve-user-hooks`.
- **Local administration.** `events/cli.mjs` provides status, retention, rebuild and confirmed deletion, never exposed through MCP. `events/bench.mjs` runs a synthetic benchmark.
- **Real-session lab.** `probe/agent-events/engine-lab.mjs`.
- **Documentation.** `docs/AGENT-EVENTS.md` (operator guide) and hook activation in `docs/DEPLOYMENT.md`.

### Changed
- `workspace_info` reports `agentHierarchy: true` and lists the agent tools.
- The session monitor keeps the `busy` status of current Claude Code CLIs (previously shown as Unknown).
- Project roots moved to `shared/project-roots.mjs`, shared by the monitor and the collector.

### Phase 1B.1 — Agent event discovery (research and prototype only)
- `docs/AGENT-EVENTS-RESEARCH.md`: official hook and subagent documentation checked against Claude Code 2.1.346 (native) and 2.1.283 (TRAE, version only); verified event fields, observed sequences for parallel, background, nested, resumed and terminated subagents; what can and cannot be reconstructed.
- `docs/ADR-004-agent-event-engine.md` (proposed): hook collector writing an append-only JSONL log, rebuildable read model (in-memory, optional `node:sqlite`), schema v1, provenance-carrying relationships, lifecycle state machine, read-only MCP contracts, bounded UI refresh, hook installation options.
- `probe/agent-events/`: diagnostic collector (privacy-filtering normalizer, silent hook entry point), relationship analyzer and isolated lab runner; the sanitized experiment traces are replayed by the tests (`test/fixtures/evidence/`).
- `test/agent-events.test.mjs`: normalization, privacy filtering, collector process guarantees, concurrency and provenance rules.
- No change to the MCP server, the UI or the deployments.

## [0.1.1]

### Changed
- Server migrated from the dependency-free JSON-RPC bridge to the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.5.0) with `StdioServerTransport`.
- View migrated to the MCP Apps SDK (`@modelcontextprotocol/ext-apps` 2.0.4): `App` class handshake, `callServerTool`, host context, display mode requests and automatic size notifications replace the hand-written `postMessage` protocol.
- Entire interface, server messages and installer output converted to English.
- Tool input validated with a strict zod v4 schema; unknown arguments and unknown projects are rejected before any local read.
- Tool output declared with an `outputSchema`; `structuredContent` is validated by the SDK.
- Responsive layout for the Claude Desktop sidebar: single-column metrics and stacked header below 360 px, host style variables honored when provided, focus-visible outlines.
- Connection badge with connecting / connected / disconnected / error states, in-flight refresh state, explicit empty state for projects without sessions, distinct messages for host timeouts, host errors and server errors.
- Installer refuses to register the connector when the UI bundle has not been built.
- CLI error mapping distinguishes timeouts from unavailability; raw CLI errors are never forwarded.

### Added
- `i18n/en.mjs`: central dictionary with `t()` interpolation, ready for additional locales.
- `workspace_info` tool: version, locale, capability flags, project identifiers and UI resource metadata.
- `app` metadata (name, version) in every `workspace_monitor` result; the view warns when UI and server versions differ.
- `build.mjs`: esbuild bundle of the view into `dist/monitor.html` (runs on `npm install`, `npm run build` and before `npm test`).
- `createServer()` export for in-process protocol tests.
- Test suite split under `test/`: core, server (in-process MCP client), stdio backward compatibility, UI bundle, i18n and installer. 28 tests.
- `.npmrc` with `engine-strict` and `save-exact`; `package-lock.json`.
- `docs/ADR-002-sdk-migration.md`, this changelog, English documentation.

### Audit remediation — Block A (blocking findings)
- F14: `build.mjs` converts file URLs with `fileURLToPath`; builds work from paths with spaces or non-ASCII characters. `buildUi()` is exported for tests.
- F05: any failed request clears project data, the last-query timestamp and the server version; a project switch never shows the previous project's metadata.
- F06: the view correlates its own requests by generation and aborts superseded ones; host notifications are accepted only while the host owns the view and must match the preceding tool input. Payloads are validated before any DOM change.
- F11: strict output schemas shared by server and view (`shared/contract.mjs`); the server returns only the parsed object in both the text block and `structuredContent` and fails closed otherwise.
- F09: compatibility claims corrected; the exact v0.1.0 stdio sequence is now a regression test asserting the documented intentional incompatibilities (ADR-002).
- View split into a testable controller (`ui/view.mjs`) and bundle entry (`ui/main.mjs`); behavioral tests run the real view against the official `AppBridge` host SDK and the real server (`test/ui-host.mjs`). New dev dependency: `jsdom` 31.2.0.
- Acceptance criteria renamed to `AC-` identifiers to avoid collisions with audit finding numbers.

### Audit remediation — Block B (deployment architecture, F01 / R01)
- Development, staging and production environments (ADR-003, `docs/DEPLOYMENT.md`). Staging and production run from independent clones pinned to one commit, each with its own `node_modules`, bundle and connector (`agent-workspace-staging`, `agent-workspace`).
- `deploy/cli.mjs` (`status`, `stage`, `promote`, `rollback`, `remove`): allowlisted connector names, Node.js 22 check, clean-checkout and commit verification, bundle hash recorded and re-verified, identical-bundle requirement on promotion, drift detection, operation lock, atomic configuration writes with backup and restore on ledger failure.
- Deployment ledger (`~/.agent-workspace/deployments.json`) records version, commit, paths, Node version and bundle hash, plus the stack of previous approved deployments. Rollback restores the previous approved deployment; the v0.1.0 entry can be adopted verbatim as the first rollback target.
- `configure.mjs` and the `install:claude` / `remove:claude` scripts removed; `npm run deploy` replaces them. The installed connector was not modified.

### Audit remediation — Block C (security and runtime hardening)
- F08: Graphify artifacts are resolved with `realpath`; links escaping the canonical project root are reported as not verified and never followed.
- F03: `WorkspaceError` for expected failures; request middleware (`Protocol.use`, experimental) replaces SDK messages that echo argument names, tool names or URIs; unexpected errors become "Internal server error."; the view displays dictionary messages only.
- F04: production bundle built with `drop: ['console', 'debugger']`; no protocol logging.
- F10: behavioral UI tests with a simulated MCP Apps host (official `AppBridge` + real server): handshake, refresh, failures, project switching, delayed results, cancellation, teardown, disconnection, host context, and a boot test of the production bundle. Static checks renamed to `test/ui-static.test.mjs` and labeled as static.
- F12: teardown aborts pending requests, clears timers, disconnects the resize observer and ignores later events.
- F13: host CSS variables and fonts are applied on connect and on context changes.
- F17: the request abort signal reaches the Claude Code subprocess; cancellation and stdin closure terminate it (tested over real stdio).

### Audit remediation — Block D (additional improvements)
- F02: the `tools/call` middleware rejects any own argument key outside the tool's allowlist (including `__proto__`) before the SDK normalizes the request; tests confirm no prototype pollution.
- F07: configuration writes re-read and compare the file with the snapshot before the backup and before the rename and abort on any difference; the backup is the exact snapshot; a failed ledger write restores the configuration only if it still holds what the tool wrote.
- F15: MCP titles, descriptions, instructions, schema descriptions, session-state labels, CLI status words and the build log come from `i18n/en.mjs`; project options are generated from the shared contract; documented exceptions listed in the dictionary.
- F16: `test/stdio-harness.mjs` gives every protocol request a deadline, correlates responses by id, rejects pending requests when the server exits and always kills the child and removes temporary files.

### Stabilization — Block E (deployment integrity, S2-01 to S2-06)
- S2-01: release registry in the ledger; existing releases are reused only when verified against trusted metadata, never re-approved; directories without metadata are unverified; rebuilds must reproduce the trusted hash; conflicting records block operations; promotion re-verifies the staged release.
- S2-02: git runs with every inherited `GIT_*` variable removed and hooks disabled.
- S2-03: a failed first deployment removes the configuration file it created.
- S2-04: promotion checks the staging connector before building and again in the snapshot it writes.
- S2-05: all paths normalized to absolute; bare Node names rejected; root and source must not overlap; `--` before clone operands.
- S2-06: verification resolves every runtime dependency and checks the connector Node binary against the release's `engines` range; status reports both.
- Rollback to an unmanaged (mutable) entry requires `--allow-unmanaged`.

### Stabilization — Block F (runtime and lifecycle, S2-07 to S2-10)
- S2-07: explicit host-request state (`initial`, `awaiting`, `closed`); late, extra, unsolicited and post-cancellation results are ignored; same-project overlap documented as a limitation.
- S2-08: shared cleanup for teardown and disconnection (pending tool call, display-mode request, timers, resize observer); DOM listeners removed on teardown; no DOM mutation after disposal.
- S2-09: the stdio harness rejects pending requests on dispose and cleans up after setup failures; cancellation tests run their setup inside the guarded block.
- S2-10: the harness finalizes on `close` after stdout drains, so buffered responses are never lost; deterministic tests with a scripted child process.

### Stabilization — Block G (compatibility and documentation, S2-11 to S2-14)
- S2-11: artifact checks use `lstat` on the resolved path and resolve again; a concurrent change yields "not verified". The remaining swap-and-restore window is documented (metadata only).
- S2-12: `engines` is `>=22.22.2 <23`, matching the pinned jsdom; CI runs Node 22.22.2 and the current Node 22 on macOS and Ubuntu.
- S2-13: listings, tool calls and resource reads are refused with `-32600` until `initialize` succeeds, restoring the v0.1.0 policy; `ping` stays available.
- S2-14: ADR-002 decision text describes the current view files, development dependencies and resize handling.

### Release closure (S3-01 to S3-04; S3-05 to S3-08 accepted as debt)
- S3-01: releases are verified against a source manifest (path, mode, SHA-256) derived from the selected commit in the trusted source repository and stored in the ledger; files are read directly, git is never run in a release, and releases keep no `.git`. Missing, modified, unexpected or mode-changed files and unsafe links are rejected. Git used for preparation ignores system and global configuration and disables hooks and `core.fsmonitor`.
- S3-02: a production build must match the approved staging manifest and bundle before it is placed or recorded; a rejected build is deleted and a correct retry succeeds.
- S3-03: `npm ls --omit=dev --all` checks the full production tree; every package imported by the server must resolve to an existing file; fresh builds pass a bounded module-load test after their integrity checks.
- S3-04: the view never enters the connected state if the host closes during initialization; size reporting is done by the view and its teardown cancels a queued frame.
- S3-05 condition: deployment writes fail closed when the configuration contains values JSON rewriting would alter (duplicate keys, non-canonical numbers); `status` reports it.

### Removed
- `monitor.html` and `test.mjs` at the repository root (replaced by `ui/`, `dist/` and `test/`).

### Unchanged
- Read-only security model, project isolation, fixed CLI command without shell, no transcript or identifier exposure, installer behavior toward other connectors.

## [0.1.0] — Workspace Foundation
- Lateral panel, project switching, session monitor and Graphify artifact detection on a minimal dependency-free MCP bridge. Validated on macOS Apple Silicon.

## [0.0.1] — Probe
- Proof of concept of the lateral MCP App panel in Claude Desktop.
