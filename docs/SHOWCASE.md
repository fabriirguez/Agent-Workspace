# Product showcase — Agent Workspace v1.0.0

Screenshots of Agent Workspace running inside Claude Desktop. Eight are real captures from the host acceptance of the v1.0 release candidates; one, **Knowledge**, is a synthetic example (below). Nothing is mocked or composed.

What was changed in the real captures before publishing, and nothing else:
- the names and relative roots of the projects on the capture machine were replaced by neutral labels (`Alpha`, `Beta`, `Gamma`), in the same fonts, with `docs/assets/tools/redact-screenshot.swift`;
- the Claude Desktop window chrome around the panel was cropped;
- the images were downscaled to 1200 px wide.

The project named `Agent Workspace` is this repository. Task, record and session labels (`T-…`, `M-…`, `Session 1`) are display handles, never raw identifiers. The footer of each real capture names the release candidate it was taken on (`rc.1` or `rc.2`); v1.0.0 is `rc.2` relabelled.

> [!NOTE]
> **The Knowledge screenshot is a synthetic example.** It shows the real v1.0.0 panel and server, rendered in headless Chrome through the official MCP Apps host bridge, over a fictional project: a generated Graphify graph of an orders service (156 nodes, 383 edges, 8 communities). No real project's code graph appears in it.

| Section | What the screenshot shows |
|---|---|
| [Overview](#overview) | Command-center counts, quick actions, providers with truthful states, agent summary |
| [Agents](#agents) | The real hierarchy: a session, its main thread, two Explore subagents with verified parents, background mode, observed states; the Claude Code session list |
| [Tasks](#tasks) | A completed read-only analysis task created from the conversation |
| [Activity](#activity) | The lifecycle timeline of one session: launches, agent starts and stops, turns, interruption, end; every item observed |
| [Knowledge](#knowledge) | *Synthetic example.* The neighbourhood of one file in a Graphify code graph, drawn in the panel |
| [Memory](#memory) | An approved record proposed by a task; the conversation could not approve it |
| [Reports](#reports) | Consolidated reports and handoff packages |
| [Integrations](#integrations) | Each provider's capabilities, version and reason, checked locally |
| [Settings](#settings) | Projects, roots, limits and the admin-CLI hint for policies |

## Overview

<img src="assets/screenshots/overview.png" width="900" alt="Overview section: counts of running agents and tasks, pending approvals and memory proposals; New task, Open tasks, Open knowledge and Check integrations buttons; the providers list with Claude Code available, Codex connected, TRAE and ChatGPT limited, Graphify configured, Obsidian limited; the agent summary counts.">

## Agents

<img src="assets/screenshots/agents.png" width="900" alt="Agents section: search and filters; a tree with Session 1 ended and observed, its main thread with two verified children, Agent 1 and Agent 2 of type Explore, stopped and observed, verified parent, background; below, the Claude Code session list with one idle interactive session.">

## Tasks

<img src="assets/screenshots/tasks.png" width="900" alt="Tasks section: state and priority filters, the scheduler line with running, queued and slots, and one task card, an analysis task run by Claude Code, completed and succeeded.">

## Activity

<img src="assets/screenshots/activity.png" width="900" alt="Activity section: a timeline of fifteen observed events for one session, newest first: session ended, turns stopped, an interruption, two agents stopped, launches returned with the background marker and the async_launched status, agents started, launches requested, session started; the task events box is empty.">

## Knowledge

<img src="assets/screenshots/knowledge.png" width="900" alt="Synthetic example of the Knowledge section: the title reads src/server.ts and its neighbors (23); below the zoom controls, the interactive graph shows the focused file src/server.ts in the centre with its functions, middleware, routes, configuration, tests and documents around it, coloured by community and connected by edges; a hint explains pan, zoom and keyboard use.">

<sub>Synthetic example: a fictional orders service, not a real project.</sub>

## Memory

<img src="assets/screenshots/memory.png" width="900" alt="Memory section: search, type filter, Add record; one approved issue record with tags, the empty pending proposals list, and the context preview form.">

## Reports

<img src="assets/screenshots/reports.png" width="900" alt="Reports section: the task report form that combines up to twenty tasks, the optional title and Generate report button, and the handoff package form with target, purpose and the include approved memory checkbox.">

## Integrations

<img src="assets/screenshots/integrations.png" width="900" alt="Integrations section: six cards. Claude Code available with execute, review, observe, cancel and structured output; Codex connected because the CLI is logged in; TRAE limited to observing sessions and handoff packages; ChatGPT limited to handoff packages; Graphify configured; Obsidian limited because only plain folders are used.">

## Settings

<img src="assets/screenshots/settings.png" width="900" alt="Settings section: the configuration card with the admin CLI command for policies, and four project cards with their roots marked present, Graphify on, no vault, task limits and memory retention.">

## Missing assets

- **Light theme.** Every screenshot shows the dark theme. The panel follows the host theme (`color-scheme` and `light-dark()` tokens), but no light-mode screenshot exists yet.
- **A generated report.** No screenshot of a rendered report exists yet.
- **Approval dialogs.** The confirmation dialogs of the app-only actions were exercised (memory approval) without a screenshot.
