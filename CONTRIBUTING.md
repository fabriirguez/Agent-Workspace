# Contributing

Thank you for your interest in Agent Workspace. Bug reports, documentation fixes and focused pull requests are welcome. For larger changes, open an issue first so the design can be agreed before you invest time.

## Ground rules

- Read [AGENTS.md](AGENTS.md): it lists the engineering rules every change must respect, for people and coding agents alike. The most important one: nothing the conversation can call may widen what agents are allowed to do.
- Use synthetic data only. Never put real credentials, transcripts, private code, project names or personal paths in issues, tests, fixtures, screenshots or commit messages.
- Security problems are reported privately, never in a public issue: see [SECURITY.md](SECURITY.md).
- Code, interface text, documentation, commits and pull requests are written in English. Interface strings live in `i18n/en.mjs` and `i18n/en/`.

## Development setup

Requirements: macOS or Linux, Node.js 22 (22.22.2 or later). Claude Desktop, the Claude Code CLI and the optional providers are needed only to try the panel on a real host; the test suite uses stub CLIs.

```sh
git clone https://github.com/fabriirguez/Agent-Workspace.git && cd Agent-Workspace
npm ci              # pinned dependencies; builds dist/monitor.html
npm test            # the full suite, in temporary directories only
```

- `npm test` registers synthetic sample projects in a temporary workspace root (`test/setup.mjs`, `test/fixtures/sample-projects.mjs`); it never reads or writes `~/.agent-workspace`.
- `npm run admin -- help` is the local administration CLI; point it at a scratch workspace with `AGENT_WORKSPACE_ROOT=/tmp/aw-dev`.
- Never register your working tree in Claude Desktop. To try a change on the host, commit it and stage that commit with `deploy/cli.mjs` (`docs/DEPLOYMENT.md`), then roll back.
- `node docs/assets/tools/check-presentation.mjs` checks the README, the showcase and the assets.

## Pull requests

1. Branch from `main` and keep the change focused on one problem.
2. Add or update tests: behaviour changes need a test that fails without them. UI changes are tested in the simulated MCP Apps host (`test/ui-host.mjs`).
3. Run `npm test`; CI runs it on macOS and Ubuntu with Node 22.
4. Update the documentation and `CHANGELOG.md` (an "Unreleased" entry) when behaviour, tools, schemas or limits change.
5. Describe what changed, why, and how you tested it.

New runtime dependencies need a strong reason: the runtime tree is deliberately small and pinned. Tool inputs and outputs keep strict schemas that fail closed, and no tool may accept a command or a shell string.

## License of contributions

The code is licensed under the Apache License 2.0 ([LICENSE](LICENSE)). Unless you state otherwise, any contribution you submit is licensed under the same terms, as section 5 of the license provides. Do not submit code you cannot license that way. Contributions to `docs/assets/branding/` are not accepted ([COPYRIGHT.md](docs/assets/branding/COPYRIGHT.md)).

## Name and logo

Forks and derived works must not use the Agent Workspace name, logo or visual identity: see [TRADEMARKS.md](TRADEMARKS.md).
