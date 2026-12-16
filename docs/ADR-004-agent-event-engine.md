# ADR-004 — Agent event engine

Status: **accepted and implemented** in v0.2.0. Proposed in Phase 1B.1; evidence in `docs/AGENT-EVENTS-RESEARCH.md`. Operator guide: `docs/AGENT-EVENTS.md`. Hook activation: `docs/DEPLOYMENT.md`.

## Context

v0.2.0 must show real agents, nested subagents, verified parent-child relationships, lifecycle states and activity history in the existing MCP Apps panel. Claude Code exposes agent lifecycle through hooks. Phase 1B.1 showed that:

- **Verified parent links** come from `PostToolUse` of the `Agent` tool: `tool_response.agentId` plus the caller's `agent_id`.
- **Foreground timing:** for foreground launches, that link arrives only at completion.
- **Membership only:** `SubagentStart` proves session membership, nothing more.
- **Missing ends:** end events are missing on abnormal termination.

The engine must keep the Phase 1A guarantees: read-only MCP, strict project isolation, no transcripts, prompts, outputs or raw identifiers, and no fabricated hierarchy.

## Decision

### 1. Ingestion: an asynchronous hook collector writing an append-only log

- **Hooks.** `events/collector.mjs` is registered as an exec-form command hook (`command` = Node 22, `args` = collector, `--data`, `--agent-workspace-hook 1`), with `async: true` and `timeout: 10`, for:
  - `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure`, `Interrupt`;
  - `PreToolUse`, `PostToolUse`, `PostToolUseFailure` with matcher `Agent|Task|SendMessage`.
- **Never blocking.** Asynchronous hooks never delay the agent. The collector prints nothing (SessionStart output would reach the agent's context), always exits 0, reads at most 4 MiB and stops itself after 8 seconds (Claude Code does not enforce `timeout` on asynchronous hooks).
- **Filter first.** The collector maps the payload's `cwd` to a configured project: the canonical project root or any existing directory inside it. Sibling worktrees, paths that resolve outside the root through symbolic links and paths that cannot be resolved (for example a deleted directory) do not match. Payloads of other directories, unrecorded events and other tools are dropped before anything is created: no directory, key or file exists for them.
- **Write.** One allowlisted record per event, appended with a single `O_APPEND` write to `<data>/projects/<project>/events/<UTC date>.jsonl`, mode 0600, directories 0700. Records are capped at 4000 bytes.
- **No links, no special files.** Below the data directory, `projects/`, `projects/<p>/` and `events/` are created one level at a time and must be real directories. Keys and logs are opened with `O_NOFOLLOW` and `O_NONBLOCK` and must be regular files. A symbolic link cannot redirect one project's events or key to another place, and a FIFO cannot block the hook; such events are dropped.
- **Data directory.** `~/.agent-workspace/data` (deployment root `data/`), outside every repository and release directory; the hook passes it explicitly.

A user-level hook runs for every Claude Code session of the user, including TRAE's bundled CLI, and receives payloads from every project before the collector drops those outside approved projects. It does not give the hook project-scoped execution.

### 2. Storage: JSONL is the source of truth; the read model is in memory

- Hooks write JSONL only. Each MCP server process reads the log through an `EventStore` (`events/store.mjs`) and keeps an in-memory read model.
- **Incremental.** Per file, the store remembers device, inode, byte offset, modification time and two fingerprints: the first 64 bytes read, and the bytes from the start of the last complete line to the offset. Every refresh opens each kept file and checks both fingerprints with a few small reads. Only appended bytes are read; a partial last line is kept until completed. A file is re-read in four cases: it shrank; it was replaced; a fingerprint differs; or its modification time changed at the same size. A deleted file is dropped. An in-place edit that grows a file while keeping both fingerprints is not detected; after editing logs by hand, run `rebuild`.
- **Recovery.** Unparseable or invalid lines are skipped and counted (`engine.malformedRecords`). Writing a new `epoch` file (admin `rebuild`) makes every reader discard its model and rebuild from the log. Symbolic links are never followed. A linked `projects/`, project or `events/` directory, or an epoch that is not a small regular file, makes the engine report `unavailable`.
- **Bounds.** The store applies these limits:
  - files older than the 14-day retention are ignored;
  - at most 48 MiB of log are read, newest files first. When the newest file alone is larger, its last 48 MiB are read from the first complete line. The window moves forward once the file has grown by another 48 MiB;
  - at most 50,000 records are held per file and returned overall, the newest by time.

  Exceeding a bound sets `engine.truncated`.
- **Multiple server processes.** Claude Desktop may start several server processes. Each has its own reader; they only read, so no coordination is needed. Concurrent tool calls in one process share one refresh (single flight).
- **SQLite is not implemented.** The synthetic benchmark (`events/bench.mjs`, below) shows no performance problem at the bounds, so the optional `node:sqlite` adapter proposed in 1B.1 was not built. It would need an evidenced problem and separate approval.

### 3. Normalized event schema (version 1)

| Field | Content |
|---|---|
| `v`, `id`, `at` | Schema version 1; random 16-hex ingest id (drops exact replays); collector receive time (ISO 8601, ms) |
| `project` | Configured project id (never a path) |
| `event` | One of the recorded hook events |
| `session`, `agent` | Keyed pseudonyms of `session_id` and `agent_id` (null on the main thread) |
| `agentType` | `agent_type` if it matches `^[A-Za-z0-9_.:-]{1,64}$` |
| `prompt` | Keyed pseudonym of `prompt_id`; used only to recognise duplicate deliveries, never as parent evidence |
| `source` / `reason` | `SessionStart.source` / `SessionEnd.reason` from fixed enumerations |
| `tool`, `toolUse` | `Agent`, `Task` or `SendMessage`; pseudonym of `tool_use_id` |
| `spawn` | `{ subagentType, background, resume }` from the `Agent`/`Task` input; never `prompt` or `description` |
| `result` | `{ agent, status }` from the `Agent`/`Task` response (pseudonym of `agentId`, status token) |
| `sendTo` | Pseudonym of the `SendMessage` target |

Validation is strict (`events/schema.mjs`): exactly the keys of the event, valid values, the directory's project, version 1. Never stored: `transcript_path`, `agent_transcript_path`, `cwd`, `scratchpad_dir`, prompts, tool input and response values other than the fields above, `last_assistant_message`, errors, environment, raw identifiers and the process ids the probe recorded.

**Keys.** Each project has its own random 32-byte key (`<data>/projects/<p>/pseudonym.key`, mode 0600), created atomically (temporary file plus hard link) on the first recorded event. Deleting a project deletes its key and starts a new pseudonym space.

### 4. Identity and relationships

- **Session** = pseudonymized `session_id`, stable across `--resume`; a `SessionStart` with `source: resume` reopens it.
- **Agent** = pseudonymized `agent_id`; a `SendMessage` resumption keeps it.
- **Display handles.** MCP responses carry `S-XXXXXX` / `A-XXXXXX` handles and ordinal labels ("Session 2", "Agent 3"). Neither raw identifiers nor pseudonyms leave the server.
  - Handles are derived one-way (SHA-256, base32) from the pseudonyms. They are unique per project and stable across refreshes and server processes.
  - On a collision, the contested handle is withdrawn for all claimants, and they are rehashed with a salt. A handle therefore never moves to another agent while that agent is retained. After the original agent leaves retention, a withdrawn handle can be reissued. For that case the explorer accepts a detail result only if its session is the one the tree shows for that agent.
  - Labels are numbered over the whole retained log of the project, so they stay stable across refreshes and windows.
- **Relationship provenance** (`events/projection.mjs`):
  - `verified-immediate-parent`: a `PostToolUse` of `Agent`/`Task` whose `result.agent` is the child. The parent is the record's caller: its `agent`, or the session's main thread when absent.
  - `session-membership`: the agent's events carry the session, but no launch result names it (yet). Shown grouped under the session, never as a child.
  - `unknown-parent` with `conflict: true`: contradicting evidence. Two different callers, a result from another session, a self-launch, a caller agent that also appears in another session, or a cycle of verified edges.
- **Never parent evidence:** ordering, timing, agent names or types, process ids and `prompt_id`.
- **Sessions are roots.** Independent sessions (interactive, background or `claude -p`) have no parent. Claude Desktop Chat is never represented as a parent.

### 5. Lifecycle

**Agent.** The start and stop events of an agent form runs:

| Situation | State | Provenance / evidence |
|---|---|---|
| A start without a later stop | `running` | observed / `subagent-start` |
| The last run has an observed stop | `stopped` | observed / `subagent-stop` |
| No start or stop; launch result `completed` | `stopped` | observed / `launch-result` |
| No start or stop; another launch status (e.g. `async_launched`) | `launched` | observed / `launch-result` |
| Only tool activity as a caller | `active-unconfirmed` | unknown / `tool-activity` |
| Running (or launched, or active) and the session ended after it started | `interrupted` | inferred / `session-ended-without-stop` |
| Running and the session is no longer running per liveness | `interrupted` | inferred / `session-not-running` |

- A stop is an observation that a run ended, not a success; no state claims an outcome.
- A start after an observed stop is a resumption (`resumptions` + 1, activity `agent-restarted`). A start while running is counted in `ambiguousStarts` and creates no run. A start after a session end that interrupted the open run closes that run as interrupted and starts a new one.
- `SendMessage` to a known agent of the same session counts in `resumeRequests`; it is not proof of a resumption. A target given by name stays unresolved and creates no agent.

**Session.** `active` (observed, `session-start`) after a start, `ended` (observed, `session-end`) when the last end follows the last start, `active` (observed, `liveness-running`) whenever `claude agents --json --all` lists it, and `ended` (inferred, `liveness-not-running`) when it is not listed and its last event is at least 120 seconds old (a grace period against listing races, not proof by itself). Without session events or liveness it is `unknown`. The real-session lab of this milestone confirmed that running `claude -p` sessions are listed. Without liveness, nothing is inferred.

### 6. Duplicates, ordering and concurrency

- **Exact replays** (same ingest `id`) are dropped.
- **Duplicate deliveries** (a hook registered twice): identical content within 1 second with no other event of the same session thread or agent in between is dropped.
- **Ordering.** Records are sorted by receive time, then id. A stop delivered up to 2 seconds before its own start (asynchronous delivery) is paired with it. A first stop with no start in the data (older than the window) is a run with an unknown start. A repeated stop changes nothing.
- Parent links come from tool results and do not depend on order. Property tests check that replays, duplicate deliveries and shuffled input leave the projection unchanged.
- **Concurrent writers** are safe through single `O_APPEND` writes; tests run 4 rounds of 32 concurrent collector processes on a fresh directory without loss.

### 7. Retention, deletion and recovery

- **Retention.** Default 14 days. The collector prunes a project's older daily files when it starts a new day; `events/cli.mjs retention --days <n>` does it on demand; the reader ignores older files anyway.
- **Deletion and rebuild.** `events/cli.mjs` (`status`, `retention`, `rebuild`, `delete --project <id> --confirm <id>`, `delete-all --confirm DELETE-ALL-AGENT-WORKSPACE-EVENTS`) is local only and never exposed through MCP. It holds a lock file and refuses symbolic links.

### 8. Read-only MCP contracts

`shared/agents-contract.mjs` defines strict input and output schemas, shared by the engine, the server and the view.

- **`workspace_agents({ project, windowHours = 24 (1..336) })`** returns:
  - the sessions active in the window, most recent first (at most 30), each with up to 200 agent nodes;
  - per agent: handle, label, type, category (custom, built-in, unknown), background flag, parent with kind, handle, provenance and conflict, state with value, provenance and evidence, times, start, stop, resumption, resume-request and ambiguous-start counts, launch status and failure;
  - up to 300 activity items, newest first, each observed or inferred;
  - counts over the whole window, engine state (`ok`, `no-data`, `unavailable`), liveness availability, malformed-record count, truncation flags, `observedAt`, and app name and version.
- **`workspace_agent_detail({ project, agent, limit = 100 (1..300) })`** returns one agent, its session, its verified children and its timeline (newest first).
- Both go through the existing hardening middleware (raw argument key allowlists, initialization gate, sanitized errors) and fail closed when the reader's output breaks the contract. No write tools exist.

### 9. UI refresh

The Agent Explorer polls only while connected and visible, with the user's consent (a toggle), every 10 seconds, single flight, with exponential backoff on errors and cleanup on teardown. The tree shows provenance explicitly. Details are in the view implementation and its tests.

### 10. Installing the hooks

Implemented in `deploy/hooks.mjs` (`docs/DEPLOYMENT.md`, "Hook activation"):
- a session-scoped settings file for a first host test;
- a reversible, ledger-recorded, drift-checked user-level registration on an explicitly named settings file, behind `--approve-user-hooks`.

Activating either on a machine is an explicit decision of its user.

## Validation

- **Automated (sanitized fixtures and synthetic data):** collector, store, projection, reader, admin CLI, MCP tools through the official client, and an end-to-end test where real collector processes feed the real server over stdio (`test/events-*.test.mjs`, `test/agents-tools.test.mjs`).
- **Experimental traces:** the 1B.1 real-session evidence is replayed in the tests.
- **Real sessions (2026-12-13, Claude Code 2.1.346, Haiku).** `probe/agent-events/engine-lab.mjs` ran parallel, background and nested agents, a session resume with SendMessage, SIGTERM and SIGKILL. It used the production hook groups and the production collector, with a stand-in project root in a scratch home. The reader reproduced the expected hierarchy. The raw log contained no path, identifier, file content or prompt text. The run results are not published; the sanitized traces the tests replay are in `test/fixtures/evidence/`.
- **Performance (synthetic, `node events/bench.mjs`, Apple Silicon):**

| Records (14 days) | Cold read and projection | Cached call | Incremental (+100 records) | Detail | Heap |
|---|---|---|---|---|---|
| 5,000 | 33 ms | 2 ms | 13 ms | 2 ms | 7 MiB |
| 50,000 | 247 ms | 2 ms | 133 ms | 7 ms | 41 MiB |

Collector run time per hook (Node start included) was 64 ms median, in the background. Under parallel load, an earlier run measured up to 400 ms cold and 240 ms incremental at 50,000 records. Each warm `claude agents --json --all` call took about 75 ms, so the 10-second refresh, which also feeds liveness through a 5-second cache, costs little.

## Consequences and known limits

- **Hierarchy claims.** Claims are limited to hook evidence. Running foreground subagents appear as session members until their launch returns; that is honest but less immediate.
- **Abnormal termination** is visible only as a labelled inferred state.
- **Asynchronous delivery can lose events emitted immediately before a process exits.** In the real lab, two main-thread `Stop` events of `claude -p` runs were not recorded; every `SessionEnd` was. A lost stop never creates a relationship; it can only leave a state that is then inferred from the session end or liveness.
- **Model-visible size.** At the bounds a `workspace_agents` result can reach hundreds of kilobytes, and its text content duplicates the structured content for MCP compatibility. The panel calls the tool itself, so this matters only when a model calls it directly.
- **Global settings.** A user-level hook is part of deployment and rollback (ADR-003) and needs explicit approval.
- **Residual same-user races.** Directory and file checks below the data directory are check-then-use: another process of the same user could swap a directory for a link between the check and the use. Node has no descriptor-relative `openat`, so this cannot be closed completely. The data directory is private (0700), so only the user's own processes can attempt it.
