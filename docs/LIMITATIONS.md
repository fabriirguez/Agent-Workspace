# Limitations, optional integrations and technical debt — v1.0.0

What v1.0.0 does not do, or does only partly. None of these blocks daily use.

## Product limitations

- **Time window.** Agents and Activity show the last 24 hours. The agent tools accept up to 14 days, but the panel has no window selector.
- **One root per task.** Tasks run in the project's first root. Order a project's roots so that the folder tasks should work in comes first.
- **One project at a time.** The panel does not point out a task that the conversation created in another project. Select that project.
- **Task cost.** A profile without a model uses the Claude Code default model, which can cost much more than a small model. Set a model per profile in Settings.
- **Analyzed revision.** A task records the commit checked out when it started. Uncommitted changes are not captured.
- **Your own Claude Code sessions.** They are observed only once the user-level hook is installed (`docs/DEPLOYMENT.md`, "Hook activation"), and only in sessions started after it. Sessions launched by workspace tasks are always observed.
- **Graph views.** Views are bounded to 200 nodes and 400 edges; the full graph stays in Graphify's own `graph.html`. Only existing graphs can be refreshed; a first build is a manual Graphify run.
- **Obsidian.** The application is neither required nor controlled. Vaults are plain Markdown folders, and saves never overwrite.
- **Host permissions.** After each deployment, check Claude Desktop's per-tool permissions (Settings → Connectors → Permissions). A blocked tool is hidden from the model.
- **Platform.** macOS with Claude Desktop. The server and the suite also run on Linux (CI), but the deployment tool writes the macOS Claude Desktop configuration.

## Optional integrations

Everything below is off until you turn it on.

| Integration | Default | How to enable |
|---|---|---|
| Write tasks | Off | `npm run admin -- policy set --project <id> --write-tasks on --confirm <id>`. Each write task still needs your approval in the panel |
| Codex reviews | Off | `npm run admin -- policy set --project <id> --codex on --codex-data-sharing on --confirm <id>`. Reviews are read-only; the project's code goes to OpenAI through your Codex login when a review runs |
| User-level hook | Not installed | `node deploy/cli.mjs hooks-install …` (`docs/DEPLOYMENT.md`). Remove it with `hooks-remove` |
| ChatGPT | Handoff packages only | An API adapter would need explicitly configured credentials; a ChatGPT subscription does not include API access |
| TRAE | Observation through hooks, and handoff | Session control needs a supported interface, and none exists |

## Non-blocking technical debt

- **Retention.** Task files and run directories have none: finished tasks stay on disk, bounded by the active-set listing.
- **Redaction** is best effort: secrets in unknown formats can pass. Approved memory is stored as written and masked only when it leaves the workspace.
- **Codex limits.** Codex has no budget or turn limit; only the timeout bounds it.
- **File races.** Same-user check-then-use races below `~/.agent-workspace` remain possible; Node has no `openat`.
- **Task origin.** Tasks created in the panel are recorded with `createdBy: model`, because both paths use the same tool.
- **Import results.** `ImportOutput` mixes blocking problems and skip notices in `problems`; `valid` is false only for the blocking ones.
