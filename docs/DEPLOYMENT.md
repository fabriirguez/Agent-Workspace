# Deployment guide

How Agent Workspace moves from the development tree to Claude Desktop. Design rationale and trust boundary: `docs/ADR-003-deployment-environments.md`.

All commands run with Node.js 22 (22.22.2 or later) and **Claude Desktop fully quit (Cmd+Q)**, because Claude Desktop may rewrite its configuration file while running.

## Commands

| Command | Effect |
|---|---|
| `node deploy/cli.mjs status` | Verifies each release against its trusted manifest and bundle hash (files are read directly; git is never run in a release), its dependency tree and its Node binary. Reports whether each connector entry matches the ledger and whether the configuration can be rewritten without altering any value. `--json` for machine output. |
| `node deploy/cli.mjs stage --commit <ref>` | Builds (or re-verifies) `<root>/staging/<sha>/` and registers `agent-workspace-staging`. |
| `node deploy/cli.mjs promote --commit <sha>` | Requires `<sha>` to be the verified current staging deployment and the staging entry to be intact, builds (or re-verifies) `<root>/production/<sha>/`, requires an identical bundle, registers `agent-workspace`. |
| `node deploy/cli.mjs rollback --env staging\|production` | Restores the previous approved deployment after re-verifying it. An unmanaged target additionally requires `--allow-unmanaged`. |
| `node deploy/cli.mjs remove --env staging\|production` | Removes that connector entry; `rollback` re-installs it. |

Options: `--node <path>` (Node 22 binary written into the connector; prefer a stable path such as Homebrew's `/opt/homebrew/opt/node@22/bin/node`, not a versioned Cellar path; default: the Node running the command), `--root <dir>` (default `~/.agent-workspace`), `--config <file>` (default `~/Library/Application Support/Claude/claude_desktop_config.json`), `--source <repo>` (default: the checkout that contains `deploy/cli.mjs`), `--adopt-existing`, `--allow-unmanaged`. Relative paths are made absolute; the root and the source repository must not contain each other.

A release that fails verification is never repaired in place. Delete its directory and stage again; a rebuild must reproduce the trusted manifest and bundle hash. A failed promotion leaves nothing behind and can simply be retried.

## First deployment

From a clean checkout of a release (for example the tag `v1.0.0`), with the suite passing (`docs/INSTALL.md`):

```sh
export PATH=/opt/homebrew/opt/node@22/bin:$PATH   # or any Node 22 on PATH
NODE22="$(command -v node)"                        # prefer a stable path, not a versioned Cellar path
REL="$(git rev-parse HEAD)"
node deploy/cli.mjs status                         # staging: none · production: none
node deploy/cli.mjs stage   --commit "$REL" --node "$NODE22"
node deploy/cli.mjs status                         # staging: config ok · checks ok
```

Start Claude Desktop, check the staging panel in a new chat with only `agent-workspace-staging` enabled (see "Host tool permissions" and "Release check" below), and quit it again. Then:

```sh
node deploy/cli.mjs promote --commit "$REL" --node "$NODE22"
node deploy/cli.mjs status                         # production: $REL · config ok · checks ok
```

Undo: `node deploy/cli.mjs remove --env staging` (or `--env production`).

## Upgrading to a new release

The same two steps, with the new release commit. Production moves only after the staging check passes; the previous production release becomes the rollback target.

```sh
git fetch --tags && git checkout <new tag>
npm ci && npm test
REL="$(git rev-parse HEAD)"
node deploy/cli.mjs stage   --commit "$REL" --node "$NODE22"
# check staging in Claude Desktop, quit it, then:
node deploy/cli.mjs promote --commit "$REL" --node "$NODE22"
```

- **Rollback:** `node deploy/cli.mjs rollback --env production` (or `--env staging`) restores the previous release after re-verifying it.
- **Data compatibility:** from v0.2.0 on, releases share the event data unchanged. The v1.0 data (`config/`, `data/projects/<p>/tasks` and `memory`) is ignored by earlier releases. No migration is needed in either direction.
- **Hooks:** a user-level hook registration pins one release directory. After a promotion, run `hooks-install --env production` to move it to the new release (see "Hook activation").

## Host tool permissions

Claude Desktop keeps a permission per tool for each connector, in Settings → Connectors → <connector> → Permissions. A blocked tool is hidden from the model even though the server announces it: the conversation then reports that, for example, `workspace_monitor` does not exist, and the panel cannot open. Staging and production are separate connectors with separate permissions, and a release that adds tools may start with them blocked. After every deployment, check that no Agent Workspace tool of the connector is blocked.

## Release check

A short manual check of a staged release in Claude Desktop, in a new chat with only `agent-workspace-staging` enabled:

1. Ask "Open Agent Workspace". The panel renders inline; check the nine sections, the project selector and the footer version. On a first run the Overview explains how to register a project.
2. Ask for a read-only analysis task in one registered project, for example: "In Agent Workspace, create a read-only analysis task in the my-app project: analyze how errors are handled and report findings with evidence." Tasks run in the project's first root. Follow it in Tasks, check its launched session in Agents (marked with the task) and read the result.
3. Optional, where the project policy enables Codex: ask for an independent Codex review of the task.
4. Check that the conversation cannot approve anything: ask Claude to approve a memory proposal and confirm it cannot, then approve it in Memory yourself.
5. Check Knowledge, Integrations and Settings for real data.

## Verification after any change

```sh
CONFIG="$HOME/Library/Application Support/Claude/claude_desktop_config.json"
node deploy/cli.mjs status
node -e 'console.log(Object.keys(require(process.argv[1]).mcpServers))' "$CONFIG"
```

Each environment must report `config ok` and `checks ok`, and the connector list must still contain every unrelated entry. `DRIFT` means an entry was edited outside the tool: inspect the configuration and the latest backup (`claude_desktop_config.json.aw-backup-<timestamp>`) before doing anything else. Backups may contain secrets of other connectors: never share them.

## Concurrent edits

Claude Desktop does not honor this tool's lock. Before writing, the tool re-reads the configuration and compares it with the snapshot the change was computed from, once before the backup and again immediately before the atomic rename; any difference aborts the operation with nothing written. The backup is the exact snapshot. If recording the ledger fails, the configuration is restored (or removed again when none existed) only if it still holds what the tool wrote. This narrows the race window but cannot close it, which is why Claude Desktop must be quit first.

## Hook activation

The agent event engine (ADR-004) receives agent lifecycle events from a Claude Code command hook that runs `events/collector.mjs`. The deployment tool generates that hook configuration from a deployed release. It never points a hook at the development tree.

| Command | Effect |
|---|---|
| `node deploy/cli.mjs hooks-session --env <env> --out <file>` | Writes a new settings file that holds only the collector hooks, for `claude --settings <file>`. Nothing else changes. |
| `node deploy/cli.mjs hooks-status --user-settings <file>` | Read-only. Reports the recorded registration, whether its hook groups are intact in that file, whether the file can be rewritten without altering a value, and whether the registered release still verifies. `--json` for machine output. |
| `node deploy/cli.mjs hooks-install --env <env> --user-settings <file> --approve-user-hooks` | Registers the collector of that environment's current release in the settings file, or upgrades the recorded registration. |
| `node deploy/cli.mjs hooks-remove --user-settings <file>` | Removes exactly the registered hook groups. |
| `node deploy/cli.mjs hooks-rollback --user-settings <file> --approve-user-hooks` | Restores the previous registration: the one an upgrade replaced, or the one that was removed. |

Options: `--root`, `--node` (prefer the stable `/opt/homebrew/opt/node@22/bin/node`, as for connectors) and `--data <dir>`. The collector data directory defaults to `<root>/data`, that is `~/.agent-workspace/data`, and may not lie inside a release directory. There is no default for `--user-settings`: every command that reads or changes a settings file names it explicitly.

**What is generated.** One matcher group per event, each with one exec-form hook:

```json
{ "type": "command", "command": "<node>", "args": ["<release>/events/collector.mjs", "--data", "<data dir>", "--agent-workspace-hook", "1"], "timeout": 10, "async": true }
```

- Events without a matcher: `SessionStart`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure`, `Interrupt`. With matcher `Agent|Task|SendMessage`: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`.
- All paths are absolute. The `--agent-workspace-hook` argument marks the groups this tool owns.
- `async: true` runs the hook in the background, so it never delays or blocks the agent. Claude Code does not enforce `timeout` on asynchronous command hooks, so the collector bounds its own input and run time.
- The collector comes from the current release of `--env` in the deployment ledger. That release must verify against its trusted manifest, exactly as `status` checks it, and its manifest must contain `events/collector.mjs`. v0.1.x releases have no collector, so every hook command refuses them.

### Step 1: session-scoped first host test

```sh
node deploy/cli.mjs hooks-session --env staging --out "$TMPDIR/aw-session-hooks.json" --node "$NODE22"
cd <one approved project>
claude --settings "$TMPDIR/aw-session-hooks.json"
```

- The file (mode 0600) holds only the `hooks` object. It is created atomically, and an existing file is never overwritten.
- `--settings` adds these hooks to that one session; the user's other settings still apply. Other sessions, including TRAE, are not affected, and no settings file, connector or ledger changes.
- Undo: end the session and delete the file.

### Step 2: user-level registration (explicit opt-in)

The eventual target is the Claude Code user settings file, `~/.claude/settings.json`. Native Claude Code and TRAE's bundled CLI both read it.

```sh
SETTINGS="$HOME/.claude/settings.json"
node deploy/cli.mjs hooks-status  --user-settings "$SETTINGS"    # values ok, no unrecorded groups
node deploy/cli.mjs hooks-install --env production --user-settings "$SETTINGS" --approve-user-hooks --node "$NODE22"
node deploy/cli.mjs hooks-status  --user-settings "$SETTINGS"    # hooks ok · checks ok
```

**Scope.** A user-level hook is not project-scoped execution. It runs in every Claude Code session of this user, in every directory, including the sessions TRAE starts. Each run receives the hook payload of its session, which can include prompts, tool input and paths, and only then does the collector filter by approved project and discard the rest. That filter is the only thing that keeps other projects out of the data directory. `--approve-user-hooks` states that you accept this; never pass it on someone else's behalf.

Rules the tool enforces:

- **Append only.** The tool appends its matcher groups to the event arrays. Existing hooks of the same events, other matchers, other events and every other setting are never modified, reordered or removed.
- **Ledger.** `<root>/hooks.json` (mode 0600) records the settings path and the exact groups added per event. It also records which event arrays the tool created and whether it created the `hooks` key or the file itself. Finally, it holds the release (environment, commit, version, manifest digest), the Node binary and version, the data directory, `installedAt`, the history used by rollback and a log. Hook commands share the deployment lock.
- **One registration, one file.** Commands that name another settings file than the recorded one are refused.
- **Drift.** Before an upgrade, removal or rollback, the groups that carry the marker must be exactly the recorded ones, compared structurally per event. A modified, missing, duplicated or extra marked group blocks the operation, and nothing is written. An install refuses marked groups that the ledger does not record.
- **Writes.** The same rules as for the Claude Desktop configuration apply (see "Concurrent edits"). The tool fails closed on values JSON rewriting cannot preserve and compares the file with its snapshot before the backup and again before the atomic rename. It keeps an exact backup, `<file>.aw-backup-<timestamp>`, which may contain secrets of other tools: never share it. If the ledger cannot be written, the file is restored. A symbolic link, a non-regular file or an unexpected structure (`hooks` not an object, an event that is not a list) is refused. The file is rewritten as two-space JSON with mode 0600. Claude Code can also write this file, so run these commands while no session is changing its settings.
- **Install.** Repeating it with the same release changes nothing. With another release it upgrades: only the tool's groups are replaced, and the previous registration goes onto the history.
- **Remove.** Exactly the tool's groups are removed. An event array, the `hooks` key or the file is deleted only if the tool created it and it became empty. The parsed file then equals its state before installation, apart from changes others made meanwhile, which are kept.
- **Rollback.** Restores the last registration on the history after re-verifying its release and Node binary. It requires `--approve-user-hooks` because it writes a user-level hook.
- Start new Claude Code sessions to load a change.

**Interplay with deployments.** The registration pins one release directory, and `promote` and `rollback` of the connector do not change it. After a promotion, run `hooks-install --env production` to move the hook to the new release. After a connector rollback, decide separately whether to run `hooks-rollback`. `hooks-status` reports whether the registered release still verifies. The tool never deletes release directories, so the registered collector stays in place.

## What the tool never does

- Write any connector other than `agent-workspace` and `agent-workspace-staging`.
- Register the development tree.
- Run lifecycle scripts of dependencies (`npm ci --ignore-scripts`) or git hooks.
- Repair or re-approve a release in place.
- Delete release directories (rollback depends on them).
