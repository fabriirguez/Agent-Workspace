# User guide — Agent Workspace (v1.0)

Agent Workspace is your local engineering command center inside Claude Desktop. You work from the normal conversation; the panel shows what is happening and is where you approve anything sensitive.

## Open the panel

Ask Claude, for example: "Open Agent Workspace". It calls `workspace_monitor`, and the panel appears inline in the conversation; it is not a separate application or web page. Pick the project at the top. The sections are:

| Section | What you see and do |
|---|---|
| **Overview** | Running agents and tasks, pending approvals and memory proposals, recent activity, provider availability |
| **Agents** | The real Claude Code agent tree: verified parents, membership-only agents, observed and inferred states, resumptions. Sessions launched by a workspace task carry its task id. Also the Claude Code session list |
| **Tasks** | Task list, filters, details (instructions, limits, progress, findings with verified evidence, cost), new task, cancel, approve or reject |
| **Activity** | Agent lifecycle and task events over time, with observed and inferred markers; "How to read the timeline" explains each event |
| **Knowledge** | Graphify graph (state, freshness, hubs, communities, search, node details, paths, dependencies, interactive graph) and the project's Markdown vault (search, notes, links, backlinks) |
| **Memory** | Approved project memory (objectives, decisions, requirements, summaries, reviews, issues), pending proposals, context preview |
| **Reports** | Consolidated reports of selected tasks; handoff packages for ChatGPT, Claude, Codex or TRAE; save to the vault or propose to memory |
| **Integrations** | What each provider can actually do on this Mac, and why |
| **Settings** | Projects, agent profiles, preferences (theme, refresh), export and import. Shows how to change the policies that only the admin CLI may change |

## Daily use

1. In Claude Desktop, start a chat with the `agent-workspace` connector enabled. Keep `agent-workspace-staging` off unless you are testing a new release.
2. Ask "Open Agent Workspace" and select the project. On a first run, register a project first: the Overview's **Add a project** opens Settings (or see `docs/INSTALL.md`, step 3).
3. Ask for engineering work in plain language, for example "Analyze how X works in My App and report findings with evidence". Claude creates read-only tasks; follow them in Tasks.
4. Read the results in Tasks, consolidate them in Reports, and save what should last: to the vault, or as a memory proposal that you approve in Memory.
5. To continue in another assistant, create a handoff package in Reports and copy or download it.
6. Approve or reject anything that needs it in the panel. Policies that widen access change only with `npm run admin`.

## Coordinate work from the conversation

Ask in plain language. Claude uses the workspace tools; you do not call them yourself. Examples:

- "In My App, analyze how the configuration loader handles corrupted files and report problems with evidence."
- "Create a review task for Codex that independently checks the findings of the last analysis."
- "What does the knowledge graph say about the dependencies of the payment module?"
- "Summarize the approved decisions of Notes Site and prepare a handoff for ChatGPT."
- "Propose the conclusions of this review to project memory."

What happens:
1. Claude picks the project, can read the approved memory and the knowledge graph, and creates a structured task: title, instructions, kind, provider, profile, priority and dependencies.
2. Read-only tasks start immediately, subject to the project's concurrency limit. Claude follows them and reads the result.
3. The Tasks section shows the same task live. The Agents section shows the Claude Code session it launched and any subagents.
4. Results are structured findings with severity and evidence (file and lines). Evidence is marked verified when the file exists in the project.

## What needs your approval

Claude cannot approve these. You do it in the panel, and each one asks for confirmation:

| Action | Where |
|---|---|
| Start a task that writes to the project | Tasks → the task (awaiting approval) → Approve or Reject |
| Approve or reject a memory proposal; add, edit, archive or delete memory | Memory |
| Save a report into the vault | Reports |
| Refresh an existing Graphify graph | Knowledge |
| Change projects, profiles or preferences; import or export | Settings |

Some policies widen what agents may do. They change only in a terminal, with the admin CLI:

```sh
cd ~/Projects/Agent-Workspace       # your checkout of the release
npm run admin -- policy show --project my-app
npm run admin -- policy set --project my-app --write-tasks on --confirm my-app
npm run admin -- policy set --project my-app --codex on --codex-data-sharing on --confirm my-app
```

- **Write tasks.** Off by default. Even with the policy on, each write task waits for your approval. Agents can use `Edit` and `Write`, never a shell.
- **Codex.** Off by default. Enabling it sends that project's code and the task to OpenAI under your Codex login.

## Tasks in detail

| Field | Meaning |
|---|---|
| Kind | `analysis`, `research`, `review` or `implementation` |
| Provider | `claude-code`; `codex` for independent reviews (default for reviews where the project allows Codex) |
| Profile | Built-in profiles (`analyst`, `researcher`, `reviewer`, `implementer`) or your own (Settings). A profile sets the provider, role, model and instructions. Coordinator profiles may use subagents |
| Access | `read-only` by default; `write` needs the policy and your approval |
| Priority, dependencies | Urgent, high, normal or low; a task can wait for others and use their results as context |
| Include memory | Adds approved project memory to the task's context |
| Limits | From the project policy: concurrency, timeout, budget in USD, turns |
| Model | From the profile. A profile without a model uses the Claude Code default model, which can cost noticeably more than a small model; set one per profile in Settings |
| Analyzed revision | The commit checked out in the project root when the task started (not uncommitted changes). Tasks run in the project's first root |

States: awaiting approval, queued, blocked (waiting for dependencies), running, completed, failed, cancelled, rejected, and interrupted (the workspace process stopped while it ran). Cancel is always available for queued and running tasks.

## Knowledge and memory

- **Graphify.** The graph is read from `graphify-out/graph.json`. If a project has no graph, build it once yourself (for example with the Graphify skill). After that, the panel can refresh it locally, without any LLM call.
- **Vaults.** A project can have a Markdown vault (`npm run admin -- vault set --project <id> --path <folder relative to home>`). The Obsidian app is optional. Saved documents go to the vault's `Agent Workspace` folder and never overwrite a file.
- **Memory.** Memory is what you approved, nothing else; transcripts and tool output are never stored there. Records keep their source (panel, task, import) and dates.
  - Retention: archived records, task summaries and progress notes expire after the project's retention period (365 days by default).
  - Objectives, decisions and requirements stay until you remove them.

## Handoffs to other assistants

Reports → Handoff builds a Markdown package with the approved memory and the task results you select:
- the target can be ChatGPT, Claude, Codex, TRAE or generic;
- download it, or copy it, and paste it into the other assistant.

Nothing is sent anywhere automatically.

## Projects and sharing

- **Projects.** Add, edit, activate and deactivate them in Settings or with `npm run admin -- projects …`.
  - Roots are folders relative to your home and must exist.
  - A project can have several roots, for example a checkout and its worktrees.
- **Sharing.** Export a template (profiles, preferences, project templates) and give it to another developer (`docs/INSTALL.md`). Templates never contain paths, policies, credentials or memory.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Claude says Agent Workspace tools do not exist, or the panel does not open | Claude Desktop keeps a permission per tool for each connector: Settings → Connectors → the connector → Permissions. No Agent Workspace tool may be blocked. Then start a new chat |
| Claude looks for an "Agent Workspace" application | Ask it to call `workspace_monitor`; the panel renders inside the chat |
| A task you started from the conversation is missing in Tasks | The panel shows one project at a time; select the task's project |
| A section says "not available" | The running server is older than the panel or lacks that tool; check Integrations and the version in the footer |
| A task is refused as "not enabled for this project" | The project's policy: `npm run admin -- policy show --project <id>` |
| No agents appear for your own sessions | Hooks are not active for them (tasks launched by the workspace are always observed). See `docs/DEPLOYMENT.md`, "Hook activation" |
| Knowledge shows "missing" | No `graphify-out/graph.json` in the project's primary root yet |
| Settings refuses a change with a revision conflict | Someone (the CLI or another panel) changed the configuration; reload and repeat |
| The configuration is invalid | `npm run admin -- projects check`; no project is available until it is fixed |
