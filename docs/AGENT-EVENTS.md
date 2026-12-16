# Agent events: operator guide (v0.2.0)

How the agent event data is collected, stored, read and administered. Design and rationale: `docs/ADR-004-agent-event-engine.md`. Hook installation: `docs/DEPLOYMENT.md`, section "Hook activation".

## What is collected

Only lifecycle metadata of Claude Code sessions whose working directory is inside a registered project root (the project registry, `~/.agent-workspace/config/workspace.json`, passed to the collector with `--config`):

- session start (with its source: startup, resume, clear, compact, fork) and end (with its reason);
- subagent start and stop, with the agent type;
- launches of the `Agent`/`Task` tool: subagent type, background flag, and from the result the launched agent and a status token such as `async_launched` or `completed`. The agent's mode comes from that status when it is one of those two (background or foreground), otherwise from the background flag;
- `SendMessage` requests: the target agent;
- main-thread turn stops, stop failures and interrupts.

Identifiers are stored as keyed pseudonyms. Never stored:
- prompts, descriptions and messages;
- tool inputs and outputs (except the fields above) and errors;
- assistant messages, transcript paths, working directories, environment values and raw identifiers.

Events from any other directory are dropped by the collector before anything is written.

**User-level hooks see everything first.** A hook registered in the user settings file runs for every Claude Code session of the user, including TRAE's bundled CLI. Each invocation receives the full hook payload of its session, which may contain prompts, tool input and paths. The collector parses it in memory, keeps the allowlisted fields of approved projects and discards the rest. The filter is the only thing that keeps other projects out of the data; the hook itself is not scoped to a project.

## Data layout

```
~/.agent-workspace/data/
  .manage.lock                         (only while an admin command runs)
  projects/<project>/
    pseudonym.key                      32 random bytes, 0600, created on the first event
    epoch                              written by "rebuild"; readers then rebuild their model
    events/YYYY-MM-DD.jsonl            one record per line, UTC days, 0600
```

Directories are 0700. The project directory names are the configured ids (`woodland`, `airlock`, `smithy`). Nothing here is ever inside a repository or a release directory.

## Reading

The MCP server reads the log through `workspace_agents` and `workspace_agent_detail`. These tools are read-only, take one project per call and return display handles, never raw or keyed identifiers. Each server process keeps its own in-memory model and reads only appended bytes. The reader never creates the data directory, a key or a file.

Engine states reported to the panel:

- `no-data`: no events recorded for the project (for example, hooks not activated yet);
- `ok`: events were read; `malformedRecords` counts skipped lines; `truncated` means a bound was reached;
- `unavailable`: the project's data directory could not be read safely, for example because it is a symbolic link or has the wrong permissions.

Liveness comes from `claude agents --json --all`, the call the session monitor already makes. It is used only to mark sessions as running, or as ended (inferred) when they are no longer listed. Without it, nothing is inferred.

## Administration

Local only; nothing here is reachable through MCP.

```sh
node events/cli.mjs status                     # per project: files, bytes, records, malformed lines, date range, key present
node events/cli.mjs retention --days 14        # delete daily files older than 14 days (the collector also prunes daily)
node events/cli.mjs rebuild [--project <id>]   # every reader discards its model and re-reads the log
node events/cli.mjs delete --project woodland --confirm woodland
node events/cli.mjs delete-all --confirm DELETE-ALL-AGENT-WORKSPACE-EVENTS
```

- Every command accepts `--data <dir>` (default `~/.agent-workspace/data`) and `--json`.
- Commands that change data take `.manage.lock`. If a command was killed and left the lock behind, remove the file.
- Symbolic links are refused, never followed.
- Deleting a project removes its events, epoch and key. New events then start a new pseudonym space, so old handles are not reused.
- Stopping collection is a hook change, not a data command: remove the hook registration (`deploy/cli.mjs hooks-remove`), then delete the data if wanted.

## Troubleshooting

| Symptom | Check |
|---|---|
| The panel says no agent events were recorded | Hooks are not active for that session, or the session runs outside the project root (sibling worktrees are separate directories and are not included). `node events/cli.mjs status` shows whether anything was written. |
| An agent stays "running" | The stop was not delivered. Asynchronous hooks can lose events emitted just before a process exits. It becomes "interrupted (inferred)" once the session end is seen or liveness reports the session gone. |
| An agent appears without a parent | Its launch result has not been recorded yet: foreground launches report at completion. Or the evidence conflicts, which is shown as a conflict. Parents are never guessed. |
| `malformedRecords` is not zero | Lines that are not valid records are skipped. `rebuild` re-reads; the log itself is never rewritten. |
| Engine `unavailable` | The data or project directory is a symbolic link or unreadable. Fix permissions (0700 directories, 0600 files). |

## Performance

Measure with synthetic data in a temporary directory:

```sh
node events/bench.mjs --records 50000
```

Results from the release candidate are in ADR-004 ("Validation").
