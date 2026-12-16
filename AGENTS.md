# Agent Workspace — engineering rules

Rules for everyone who changes this repository, people and coding agents alike. `CONTRIBUTING.md` has the workflow.

- Read README.md, docs/ADR-005-command-center.md and the ADR of the layer you change before changing code.
- Do not read or transmit credentials, transcripts or private graphs without an explicit requirement. Never use bypassPermissions.
- Keep projects separated and distinguish real, simulated and unknown data. Never infer an agent's parent from names, ordering, timing or process ids.
- No tool may accept commands, shell strings or (for model-visible tools) filesystem paths. Inputs and outputs keep strict schemas that fail closed.
- Anything that widens what agents may do stays out of the conversation: approvals go through app-only tools in the panel, and policies through the local admin CLI.
- Never add Claude Code hooks to user, project or managed settings as a side effect; agent event probes run only in isolated labs (`probe/agent-events/README.md`).
- Never register a working tree in Claude Desktop. Staging and production change only through `deploy/cli.mjs` (docs/DEPLOYMENT.md).
- Work on a branch and through a pull request; run `npm test` with Node 22. Tests use temporary directories, stub CLIs and synthetic projects only. Document limitations.
- All source code, interface labels, documentation, commits and pull requests are written in English. User prompts and agent-generated reports keep their original language.
