# ADR-003 — Separate development, staging and production environments

Status: accepted for v0.1.1 (audit finding F01 / review item R01). Not yet applied to the installed connector; migration requires explicit approval.

## Context

The v0.1.0 installer registered `agent-workspace` in Claude Desktop with the Node binary and the absolute path of `server.mjs` **inside the development working tree**. Whatever branch or uncommitted change is present there is what Claude Desktop runs at its next start. Removing the entry did not restore any previous build, because no previous build was recorded. Coding agents (TRAE, Claude Code, Codex) work in that same tree.

## Decision

Three environments with separate code locations:

| Environment | Code location | Connector | Who changes it |
|---|---|---|---|
| Development | The Git working tree of this repository (mutable) | none | Developers and coding agents |
| Staging | `<root>/staging/<commit>/` — independent clone detached at the release candidate, own `node_modules` and `dist/` | `agent-workspace-staging` | `deploy/cli.mjs stage` |
| Production | `<root>/production/<commit>/` — independent clone detached at an approved commit, own `node_modules` and `dist/` | `agent-workspace` | `deploy/cli.mjs promote` |

`<root>` defaults to `~/.agent-workspace` and is outside the repository. The deployment ledger `<root>/deployments.json` records, per environment, the current deployment (commit, version, checkout, server path, Node binary and version, SHA-256 of the UI bundle, timestamp) and the stack of previous approved deployments.

Rules enforced by `deploy/`:

- Only the two allowlisted connector names can be written. `agent-workspace-probe` and every other entry are preserved as parsed.
- Releases are built in a temporary directory and moved into place only after verification against a source manifest derived from the trusted commit (see "Trust boundary and release integrity"): no git metadata is kept in a release and none is consulted.
- The connector command must be Node.js 22 (`<node> --version` is checked) and must be given as a path; all paths are made absolute before they are used or stored.
- Promotion takes the exact commit currently in staging, rebuilds it in a separate production checkout and aborts unless the production UI bundle is byte-identical to the staged one.
- Every change first checks that the connector entry still matches the ledger (drift detection). A manual edit blocks all operations until resolved.
- An existing entry that the ledger does not know (the v0.1.0 installation) is replaced only with `--adopt-existing`, which records it verbatim as a transitional fallback.
- Rollback restores the previous approved deployment of that environment, after re-verifying its checkout, bundle hash, dependencies and Node binary. Rolling back to an unmanaged entry additionally requires `--allow-unmanaged`, because such an entry may point at a mutable checkout. Removing an entry pushes it onto the history, so rollback can re-install it.
- Operations are serialized by a lock file in `<root>`. Configuration writes are atomic and backed up; if the ledger cannot be written, the configuration is restored.
- The configuration is rewritten with `JSON.parse`/`JSON.stringify`. Before any write, the tool scans it for values that this would alter (duplicate keys, numbers whose text is not canonical, such as integers above 2^53) and refuses to write if any exist; `status` reports the result. Whitespace and string escape forms are normalized; string values are unchanged (S3-05, accepted debt with this condition).

## Trust boundary and release integrity

**Trusted:** the local deployment ledger (`<root>/deployments.json`, mode 0600, inside a 0700 directory), the source repository and the commit selected for deployment, the Node.js runtime and npm used by the tool, and the operating system and user account. **Untrusted until verified:** every release directory. The tool does not protect against an attacker who controls the trusted components; anyone able to rewrite the ledger or the source repository as this user can defeat the checks. No custom cryptography or signing is used.

Release integrity (S2-01, S3-01):

- For every release it builds, the tool derives a source manifest from the selected commit in the trusted source repository (`git ls-tree` and `git cat-file` there, never in a release): each tracked path, its mode and the SHA-256 of its content. Submodules and links that point outside the release are refused.
- Releases are built in a fresh temporary clone; its `.git` directory is removed before the build. The build is then verified against the manifest, and only after it passes is it moved into place and recorded in the ledger (`releases`) with the manifest, its digest and the UI bundle SHA-256.
- Verification reads the release files directly. Every file outside `node_modules` and `dist` must be in the manifest with the same content and executable bit; missing, modified or unexpected files (including a planted `.git`), and symbolic links that are not in the manifest or point outside the release, are rejected. `dist` may contain only the bundle, whose hash must match. `.DS_Store` files are tolerated. Git is never run inside an existing release, so its index flags (`skip-worktree`, `assume-unchanged`) and configuration (`core.fsmonitor`, hooks) have no effect.
- An existing release is reused only with trusted metadata and only if it verifies; verification never regenerates trusted metadata. A directory without metadata, or recorded by an older ledger without a manifest, is unverified: delete it and stage again to rebuild. A rebuild must reproduce the trusted manifest and bundle hash.
- Conflicting records for one release (registry entry, current or history, manifest digest) block every operation on it.
- Git used for preparation runs without inherited `GIT_*` variables, without system or global configuration, with hooks and `core.fsmonitor` disabled and only the local file protocol allowed. The `core.fsmonitor` override is defense in depth: the commands run in the source repository do not read its working tree.

Transactional approval (S3-02):

- Promotion re-verifies the staged release against its trusted metadata, checks that the staging connector still points at it (before building and again in the configuration snapshot that is written), and builds production in a temporary directory.
- The production build must match the approved staging manifest digest and bundle hash **before** it is moved into place or recorded. A rejected build is deleted and leaves no ledger entry, so a later correct build is not blocked. The production connector, its current deployment and its rollback history are unchanged by a failed promotion.

Runtime dependencies (S2-06, S3-03):

- `npm ls --omit=dev --all`, run with the npm next to the selected Node binary, checks the installed production tree including transitive packages.
- Every package specifier imported by the server's first-party module graph (found statically, starting at `server.mjs`) must resolve to an existing file, which covers package exports and subpath imports.
- The connector's Node binary must satisfy the release's `engines` range.
- A freshly built release, after it passed every integrity check, must load its module graph in a bounded test (`import` of `server.mjs` with no stdin and an empty `HOME`; the MCP server does not start). Existing releases are never executed to establish integrity.
- Dependency-free releases such as v0.1.0 need none of this and remain supported.

Residual limitations, accepted:

- File contents inside `node_modules` are not hashed. The checks prove that the dependency tree is complete and that imported files exist, not that every dependency file is unmodified; this is not a cryptographic verification of dependencies.
- The `engines` check understands the form `>=A[.B[.C]] <D` used by this project and fails closed on any other form.
- Verification of an existing release is a point-in-time check; a file changed after verification and before Claude Desktop starts is not detected.

## Options considered

- **Git worktrees** (`git worktree add --detach`): cheap and share objects, but stay linked to the development repository. `git worktree prune`/`remove`, repository moves or object maintenance run by an agent in the development tree can break them. Rejected for production; clones cost a few megabytes and are fully independent.
- **Copying files without Git**: loses the ability to prove which commit is installed and whether it was modified. Rejected.
- **Environment variables in the connector entry** to carry commit metadata: unknown interaction with how Claude Desktop builds the child environment. Rejected; metadata lives in the ledger.

## Consequences

- The development tree is never registered in Claude Desktop again once the migration is done.
- The adopted v0.1.0 entry is a transitional fallback, not a safe rollback target: it runs whatever is checked out in the legacy directory. The migration plan in `docs/DEPLOYMENT.md` therefore first establishes an immutable, validated v0.1.0 production release, and the tool refuses to roll back to the adopted entry without `--allow-unmanaged`.
- `configure.mjs` and the `install:claude` / `remove:claude` scripts are removed; `npm run deploy -- <command>` replaces them.
- Release directories are kept on disk so that rollback works; pruning is a manual operation for now.
- The lock only coordinates this tool. Claude Desktop or a person editing the configuration concurrently is detected through drift and through the configuration change check described in docs/DEPLOYMENT.md, not prevented.
- `process.execPath` of a Homebrew keg resolves to a version-specific Cellar path that disappears on upgrade. The tool warns and accepts `--node /opt/homebrew/opt/node@22/bin/node`.
