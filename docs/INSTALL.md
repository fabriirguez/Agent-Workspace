# Installation guide

How to install Agent Workspace on a Mac for daily use, or for another developer starting from a shared workspace template. Everything runs locally. No cloud service is involved.

## Requirements

| Requirement | Notes |
|---|---|
| macOS with Claude Desktop | With MCP Apps support (the panel renders inside the chat) |
| Node.js 22 (22.22.2 or later) | For example the Homebrew `node@22` keg (`brew install node@22`): `/opt/homebrew/opt/node@22/bin/node`. The global Node does not need to change |
| Claude Code CLI at `~/.local/bin/claude` | Logged in. Used for session status, agent liveness and task execution |
| Optional: Codex CLI (`codex`) | Logged in. Used for independent reviews when a project enables it |
| Optional: Graphify | In its own Python environment, for example `~/.graphify-venv/bin/graphify`. Used for knowledge graphs. Set `GRAPHIFY_BIN` to an absolute path if it lives elsewhere |
| Optional: an Obsidian-compatible vault | Any folder of Markdown notes. The Obsidian app itself is not required |

## 1. Get the code and verify it

```sh
git clone https://github.com/fabriirguez/Agent-Workspace.git ~/Projects/Agent-Workspace
cd ~/Projects/Agent-Workspace
# optional: git checkout <release tag>           # for example v1.0.0
export PATH=/opt/homebrew/opt/node@22/bin:$PATH  # or any Node 22 on PATH
npm ci          # pinned dependencies; builds dist/monitor.html
npm test        # full suite; nothing outside temporary directories is touched
```

Any folder works; Claude Desktop never runs this checkout directly (step 2).

## 2. Deploy a release to Claude Desktop

Claude Desktop never runs the development tree. The deployment tool builds verified, immutable releases under `~/.agent-workspace/{staging,production}/<commit>/` and registers the connectors `agent-workspace-staging` and `agent-workspace` (`docs/DEPLOYMENT.md`). Quit Claude Desktop (Cmd+Q) first.

```sh
NODE22="$(command -v node)"
REL="$(git rev-parse HEAD)"
node deploy/cli.mjs status
node deploy/cli.mjs stage --commit "$REL" --node "$NODE22"
# open Claude Desktop, check the staging panel, quit again, then:
node deploy/cli.mjs promote --commit "$REL" --node "$NODE22"
```

After each deployment, open Claude Desktop → Settings → Connectors → the connector → Permissions. No Agent Workspace tool may be blocked: blocked tools are hidden from the model. Then ask "Open Agent Workspace" in a new chat; the panel renders inside the conversation.

## 3. Register your first project

No project is built in. On a first run the panel's Overview says so and offers **Add a project**, which opens Settings; the conversation answers "No project is registered yet" until one exists. Register a project in the panel or with the admin CLI; the first change writes `~/.agent-workspace/config/workspace.json` (mode 0600). A project is an id, a label and one or more roots: folders relative to your home folder that must already exist (the tool never creates project folders). Until you choose a default project (Settings → Preferences), the first active project is the default.

```sh
npm run admin -- projects list
npm run admin -- projects add --id my-app --label "My App" --root Projects/my-app
npm run admin -- projects add --id notes-site --label "Notes Site" --root Projects/notes-site
npm run admin -- projects deactivate --project notes-site
npm run admin -- projects check
```

Every change in the panel needs a confirmation. Set `AGENT_WORKSPACE_ROOT` to keep the configuration and data somewhere other than `~/.agent-workspace`.

## 4. Decide what agents may do (local policy)

These policies widen what agents can do, so they change only here, never in the panel or through the model. Turning anything on requires `--confirm <project id>` and prints a warning.

```sh
npm run admin -- policy show --project my-app
npm run admin -- policy set --project my-app --codex on --codex-data-sharing on --confirm my-app   # Codex reviews (sends code to OpenAI)
npm run admin -- policy set --project my-app --write-tasks on --confirm my-app                     # allow write tasks (each still needs approval)
```

Defaults:
- read-only Claude Code tasks are on;
- write tasks are off;
- Codex is off.

## 5. Optional: knowledge and memory

- **Graphify.** Build the first graph yourself in the project (for example with the Graphify skill or `graphify update <project>`). The panel shows it, and can refresh an existing graph on request.
- **Vaults.** Attach a Markdown vault to a project with `npm run admin -- vault set --project my-app --path Notes/MyApp`. The panel saves approved documents into the `Agent Workspace` folder of that vault, never overwriting a file.
- **Memory.** Memory starts empty and holds only records you approve in the panel.

## 6. Optional: agent event hooks

Observing your own Claude Code sessions, as opposed to the tasks the workspace launches, needs the hook collector. First test it in one session (`hooks-session`), then register it at user level only when you accept that it receives every session's payload before filtering (`docs/DEPLOYMENT.md`, "Hook activation").

## Sharing a workspace template with another developer

On the source machine:

```sh
npm run admin -- export --scopes profiles,preferences,project-templates --out ~/Desktop/agent-workspace-template.json
```

The bundle contains agent profiles, preferences and project templates (ids, labels, descriptions, knowledge flags, limits, retention). It never contains roots, absolute paths, policies, provider settings, credentials or memory. Memory is exported only with the explicit `memory` scope, for one project, with `--confirm`.

On the other developer's machine, after steps 1 and 2:

```sh
npm run admin -- import --file ~/Downloads/agent-workspace-template.json            # validate: prints what would change
npm run admin -- projects add --id my-app --label "My App" --root Projects/my-app   # templates never create projects
npm run admin -- import --file ~/Downloads/agent-workspace-template.json --apply
```

Templates update only existing projects with matching ids, and never their roots, vaults or policies. Each developer decides their own policies (step 4).

## Uninstall

```sh
node deploy/cli.mjs remove --env production
node deploy/cli.mjs remove --env staging
node deploy/cli.mjs hooks-remove --user-settings ~/.claude/settings.json   # only if hooks were registered
rm -rf ~/.agent-workspace                                                   # deletes releases, configuration, events, tasks and memory
```
