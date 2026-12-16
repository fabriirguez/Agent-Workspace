# Agent events research (Phase 1B.1)

Date: 2026-12-13. Scope: can Agent Workspace observe real Claude Code agents and reconstruct verified parent-child relationships without reading transcripts? This document records what the official documentation says, what a bounded experiment with the installed CLI showed, and what can and cannot be reconstructed.

Sanitized traces of the experiments, replayed by the test suite: `test/fixtures/evidence/agent-event-traces.json`. Probe code: `probe/agent-events/` (diagnostic only, not used by the server).

## Sources and versions

| Source | Version / date | Used for |
|---|---|---|
| https://code.claude.com/docs/en/hooks | fetched 2026-12-13 | Hook events, input fields, exit codes, stdout handling, configuration |
| https://code.claude.com/docs/en/sub-agents | fetched 2026-12-13 | Definitions, nesting, background, resumption |
| https://code.claude.com/docs/en/settings | fetched 2026-12-13 | Settings scopes, `--settings`, precedence |
| Native CLI `~/.local/bin/claude` | 2.1.346 | Experiment |
| TRAE bundled CLI (`~/.trae/extensions/anthropic.claude-code-2.1.283-…/native-binary/claude`) | 2.1.283 | Version check only; not exercised |

## What the documentation states

- **Hook events relevant to agents:** `SessionStart` (`source`: startup, resume, clear, compact, fork), `SessionEnd` (`reason`), `SubagentStart`, `SubagentStop`, `PreToolUse` / `PostToolUse` / `PostToolUseFailure` for the `Agent` tool (formerly `Task`, still accepted as an alias), `Stop`, `StopFailure`, `Interrupt`.
- **Common fields:** `session_id`, `transcript_path`, `cwd`, `hook_event_name`, and conditionally `prompt_id`, `permission_mode`, `effort`, `agent_id`, `agent_type`. `agent_id` and `agent_type` are present on `SubagentStart`/`SubagentStop` and on tool events that fire inside a subagent.
- **No documented parent field:** no hook field names the parent agent or the tool call that spawned an agent.
- **Nesting:** subagents can spawn subagents, 3 levels below the main conversation by default (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`).
- **Background:** custom subagents spawned from the main conversation run in the background by default; `run_in_background` on the `Agent` call controls it.
- **Resumption:** completed subagents are resumed with `SendMessage` to their agent ID; transcripts live under `~/.claude/projects/<project>/<session>/subagents/`.
- **Hook output safety:** plain stdout of `SessionStart`, `UserPromptSubmit` and `PostToolUse` hooks is added to the model's context, and exit code 2 can block `PreToolUse` or prevent a `SubagentStop`. A collector must print nothing and always exit 0.
- **Configuration:** hooks live in settings files (user, project, local, managed), plugins, skill or subagent frontmatter, or `--settings` for one session. Project-file hooks wait for workspace trust; `-p` does not grant trust.

## Experiment

**Setup.** A throwaway lab project in the session scratch directory, `claude -p` with:

- **Hooks:** `--settings` containing only the probe hooks, and `--setting-sources local`, so no user or project settings were loaded.
- **Isolation:** `--strict-mcp-config`, so no MCP servers ran; `--agents` with two session-scoped Haiku subagents; a read-only tool allowlist (`Agent`, `Read`, `Glob`, `SendMessage`) with `Bash`, `Edit`, `Write` and the web tools denied.
- **Environment:** clean, with no inherited `CLAUDE_*` variables.

Nothing global was modified. Four sessions ran, 4 to 18 seconds each, for a total model cost of about USD 0.02. Claude Code stored its usual transcripts for those lab sessions; the probe never read them.

**What the collector kept:**
- Event names, keyed pseudonyms of identifiers, agent types, spawn flags and statuses.
- The names, never the values, of the payload fields.
- Everything else was discarded in memory.

### Observed field names (native CLI 2.1.346)

| Event | Payload keys |
|---|---|
| `SessionStart` | `cwd`, `hook_event_name`, `session_id`, `source`, `transcript_path` |
| `SessionEnd` | `cwd`, `hook_event_name`, `prompt_id`, `reason`, `session_id`, `transcript_path` |
| `SubagentStart` | `agent_id`, `agent_type`, `cwd`, `hook_event_name`, `prompt_id`, `session_id`, `transcript_path` |
| `SubagentStop` | `agent_id`, `agent_transcript_path`, `agent_type`, `background_tasks`, `context_window`, `cwd`, `effort`, `hook_event_name`, `last_assistant_message`, `model`, `permission_mode`, `prompt_id`, `session_crons`, `session_id`, `stop_hook_active`, `transcript_path` |
| `Stop` | as `SubagentStop`, without the `agent_*` keys |
| `PreToolUse` (`Agent`) | `context_window`, `cwd`, `effort`, `hook_event_name`, `model`, `permission_mode`, `prompt_id`, `session_id`, `tool_input`, `tool_name`, `tool_use_id`, `transcript_path`, plus `agent_id`, `agent_type` inside a subagent |
| `PostToolUse` (`Agent`) | the above plus `duration_ms`, `tool_response` |
| `tool_input` (`Agent`) | `description`, `prompt`, `run_in_background`, `subagent_type` |
| `tool_response` (`Agent`) | `agentId`, `agentType`, `status`, `isAsync`, `content`, `outputFile`, `canContinueAgent`, `canReadOutputFile`, `totalDurationMs`, `totalTokens`, `totalToolUseCount`, `usage`, and others |

`tool_response.status` values seen: `async_launched` for background launches, returned immediately, and `completed` for foreground launches, returned at completion. The `SendMessage` tool response carried no `agentId`.

### Observed sequences

**Two parallel top-level subagents and one nested subagent.** Times in milliseconds from session start:

```
   0 SessionStart S1 (startup)
1537 PreToolUse  Agent T1  main thread  probe-reader  background=true
1629 SubagentStart A1 probe-reader
1630 PostToolUse Agent T1  result agent=A1 status=async_launched
1878 PreToolUse  Agent T2  main thread  probe-reader  background=false
1946 SubagentStart A2 probe-reader
4046 SubagentStop  A1
5004 SubagentStop  A2
5070 PostToolUse Agent T2  result agent=A2 status=completed
6756 PreToolUse  Agent T3  main thread  probe-coordinator
6822 SubagentStart A3 probe-coordinator
11129 PreToolUse Agent T4  caller A3    probe-reader
11192 SubagentStart A4 probe-reader
12853 SubagentStop  A4
12924 PostToolUse Agent T4  caller A3  result agent=A4 status=completed
13877 SubagentStop  A3
13942 PostToolUse Agent T3  result agent=A3 status=completed
15720 Stop        S1
15797 SessionEnd  S1 (other)
```

**Resumption** (`claude -p --resume S1`, `SendMessage` to A1):

```
16280 SessionStart S1 (resume)              new hook process, same session_id
17393 PreToolUse  SendMessage to=A1
17474 SubagentStart A1                       same agent_id as before
18535 Stop        S1
19373 SubagentStop  A1
20087 Stop        S1
20153 SessionEnd  S1 (other)
```

**SIGTERM while a foreground subagent ran:** `SessionStart`, `PreToolUse` (`Agent`), `SubagentStart A5`, `SessionEnd (other)`. There was no `SubagentStop` and no `PostToolUse` for A5.

**SIGKILL while a foreground subagent ran:** `SessionStart`, `PreToolUse` (`Agent`), `SubagentStart A1`. There was no `SessionEnd`, no `SubagentStop` and no `PostToolUse`.

All hooks of one session run from the same process. Subagents run in-process, so a process identifier cannot distinguish agents.

## Findings

1. **The immediate parent is verifiable.** The `PostToolUse` of an `Agent` call carries `tool_response.agentId`, the launched agent. When it fires inside a subagent it also carries that subagent's `agent_id`, the caller. The pair is an explicit, documented-by-payload link: the caller launched that agent. On the main thread the caller is the session's main conversation. This held for:
   - parallel top-level launches;
   - a background launch;
   - a nested launch (A3 → A4).
2. **Timing differs by mode.**
   - Background launch: the link exists as soon as the launch returns (`async_launched`).
   - Foreground launch: the link exists only when the subagent completes. While a foreground subagent runs, only its session membership is verified.
3. **`SubagentStart` alone proves only membership.** It has `session_id`, `agent_id` and `agent_type`, but no tool-use identifier. Pairing it with the preceding `PreToolUse` by order would be inference, not evidence. This matters with parallel launches.
4. **Resumption keeps identities.** `--resume` reuses the `session_id` (`source: resume`); `SendMessage` re-starts the same `agent_id`. A second `SubagentStart` for a known agent is a resumption, not a new agent.
5. **Termination events are not guaranteed.**
   - SIGTERM still produced `SessionEnd`, but no `SubagentStop`.
   - SIGKILL produced neither.
   - Missing ends must be inferred from liveness and inactivity, and labelled as inferred.
6. **Session kinds.** `claude agents --json --all` exposes `pid`, `cwd`, `kind` (`interactive` or `background`), `startedAt`, `sessionId`, `name`, `status`, and no parent field. Background sessions dispatched from agent view are independent sessions; hooks give no link to the session that dispatched them.
7. **Internal agents.**
   - Built-in agents spawned through the `Agent` tool (Explore, Plan, general-purpose, claude-code-guide) appear like custom ones, with their `agent_type`.
   - Agents that Claude Code starts without an `Agent` tool call would appear with `SubagentStart` but no tool result, so session membership only. None were observed in this experiment.
8. **Claude Desktop Chat** is never part of the chain: Claude Code sessions are separate processes that the chat neither launches nor parents.

## Native CLI and TRAE

TRAE bundles Claude Code 2.1.283; the native CLI is 2.1.346. The hook protocol is the same product, but the field set differs by version (for example `scratchpad_dir` from 2.1.257, newer fields such as `context_window` and `effort`). TRAE sessions were not exercised: doing so would require user-level hooks.

TRAE sessions should be treated as "same events, version-dependent fields": a collector must tolerate missing fields and never require a field to classify an event.

## What can be reconstructed reliably

| Relationship or state | Evidence | Reliability |
|---|---|---|
| Agent belongs to session | `session_id` on its events | Verified session membership |
| Agent's immediate parent (main thread or subagent) | `PostToolUse` of `Agent` with `tool_response.agentId` and the caller's `agent_id` (absent on the main thread) | Verified immediate parent; for foreground launches only after completion |
| Agent type, background flag | `agent_type`, `tool_input.run_in_background` | Verified |
| Agent resumed | `SendMessage` target plus a later `SubagentStart` with a known `agent_id` | Verified |
| Agent completed | `SubagentStop` | Verified |
| Session ended | `SessionEnd` | Verified when present |
| Agent or session terminated abnormally | Absence of end events plus liveness or inactivity | Inferred only |
| Running foreground agent's parent | Ordering of `PreToolUse` and `SubagentStart` | Not verifiable; shown as unknown parent until the tool result arrives |
| Parent of a dispatched background session | None | Unknown |

## Additional supported instrumentation that would help

- A tool-use or parent identifier on `SubagentStart` would verify foreground parents while they run. It is not documented and was not observed.
- Recording `background_tasks` on `Stop` and `SubagentStop` (a structural field, values not inspected here) may show which background agents are still running at a stop. It needs an allowlisted structural extraction and review before use.
