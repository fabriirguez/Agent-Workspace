# Security policy

Agent Workspace runs locally, launches command-line agents on your projects and handles their results, so security reports are welcome and taken seriously. The security model itself (trust boundaries, stored data, permissions, redaction, residual risks) is documented in [docs/SECURITY.md](docs/SECURITY.md).

## Supported versions

| Version | Supported |
|---|---|
| 1.0.x (latest release) | Yes |
| Earlier versions | No |

## Reporting a vulnerability

Please do **not** open a public issue, discussion or pull request for a vulnerability.

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability** (GitHub private vulnerability reporting). Include:

- the version or commit, your macOS, Node.js, Claude Desktop and Claude Code versions;
- what an attacker could do, and the conditions it needs (for example a malicious repository, graph, vault note or tool result);
- steps to reproduce, ideally with a synthetic project. Never send real credentials, private code, transcripts or personal data.

Reports are handled by the maintainer on a best-effort basis: acknowledged, investigated, fixed in a new release and credited in the release notes unless you prefer otherwise. Please allow a reasonable time for a fix before any public disclosure.

## Scope

In scope, for example:

- a way for the model or a tool result to approve an action, change a policy or reach an app-only tool without the panel;
- escaping a project root, following a symbolic link out of it, or reading files outside the registered projects;
- command or argument injection into the Claude Code, Codex or Graphify processes;
- leaking secrets, transcripts, raw session identifiers or absolute paths through model-visible tool outputs;
- tampering with releases, the deployment ledger, the Claude Desktop configuration or Claude Code settings beyond what `deploy/cli.mjs` documents.

Out of scope: vulnerabilities in Claude Desktop, Claude Code, Codex, Graphify or other third-party software (report them to their vendors); the documented residual risks and best-effort redaction in [docs/SECURITY.md](docs/SECURITY.md), unless you find a way to make them worse; issues that need an already compromised user account.
