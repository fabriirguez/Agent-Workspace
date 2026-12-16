# ADR-002 — Migrate to the official MCP TypeScript SDK and MCP Apps SDK

Status: accepted for v0.1.1, pending validation on the macOS host.

## Context

v0.1.0 shipped a hand-written, dependency-free JSON-RPC bridge on both sides: `server.mjs` parsed stdio lines itself and `monitor.html` implemented the MCP Apps `postMessage` protocol by hand. It worked on the user's Mac but was explicitly "not a complete MCP implementation" and would drift as the protocol evolves. The v0.1.x acceptance criteria listed the SDK migration as criterion F10, to be delivered in a separate PR.

At the time of this decision (2026-12-12) the npm registry shows:

| Package | `latest` | Notes |
|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | Legacy monolithic SDK (v1 line) |
| `@modelcontextprotocol/server` / `client` / `core` | 2.5.0 | SDK v2, split packages, requires zod ^4.2 and Node ≥ 20 |
| `@modelcontextprotocol/ext-apps` | 2.0.4 | MCP Apps SDK. Peer deps: `@modelcontextprotocol/{core,client,server}` ^2.0.0, zod ^4.2.0 |
| `@modelcontextprotocol/ext-apps` 1.7.5 | — | Last 1.x; peer dep `@modelcontextprotocol/sdk` ^1.29.0 |

A 2.1.0 of ext-apps exists on the registry but the `latest` dist-tag still points to 2.0.4; the 2.1.0 changes (WebMCP bridge, PDF annotations, framing rules) are not needed here.

## Options

1. Keep the custom bridge. Zero dependencies, but every protocol change is our maintenance burden and no official validation of messages.
2. `@modelcontextprotocol/sdk` 1.x with `ext-apps` 1.7.5. Compatible pair, but the 1.x SDK is the legacy line and ext-apps 1.x receives no new development.
3. `@modelcontextprotocol/server` 2.5.0 with `ext-apps` 2.0.4 and zod 4. The current, mutually declared compatible pair according to the ext-apps peer dependencies and README.

## Decision

Option 3. Versions pinned exactly:

- `@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/client` 2.5.0 (declared explicitly because ext-apps peers on it and the view bundles it), `@modelcontextprotocol/ext-apps` 2.0.4, `zod` 4.6.7.
- Development dependencies: `esbuild` 0.28.2 to bundle the view, and `jsdom` 31.2.0 for the simulated-host UI tests.

Server: `McpServer` + `StdioServerTransport`; `registerAppTool` / `registerAppResource` from `ext-apps/server` so the tool carries both `_meta.ui.resourceUri` and the legacy `_meta["ui/resourceUri"]` for older hosts. Strict zod input schemas and an output schema; the SDK validates both.

View: the `App` class from `ext-apps` with `autoResize: false` and the view's own size reporting through `sendSizeChanged` (so a queued frame can be cancelled on teardown), `callServerTool`, `requestDisplayMode`, host context handlers and `onteardown`. The controller is `ui/view.mjs`, the bundle entry `ui/main.mjs`, the template `ui/monitor.html`; `build.mjs` bundles them into one self-contained `dist/monitor.html`, because the resource is delivered as a single HTML document and the host sandbox allows no external scripts. `shared/contract.mjs` holds the identifiers and schemas used by both sides.

Strings: a single dictionary `i18n/en.mjs` is imported by the server, the deployment tool, the build and the view. User prompts and agent-generated reports are data, not UI, and are never translated.

## Consequences

- The wire protocol between view and host is unchanged between ext-apps 1.x and 2.x, so hosts that rendered v0.1.0 should render v0.1.1. This still has to be confirmed on the macOS host.
- stdio compatibility holds for spec-compliant hosts only. See "Intentional incompatibilities" below; the exact v0.1.0 test sequence is kept as a regression test that asserts the documented behavior, not full compatibility.
- The resource grows from ~8 KiB to ~500 KiB because the MCP client, core schemas and zod are bundled into the view. Acceptable for a local stdio connector; tracked as a known limitation.
- A build step is now required. `npm install` (`prepare`), `npm run build` and `npm test` (`pretest`) all produce `dist/monitor.html`; `dist/` is not committed and a release without it fails verification.
- Node.js `>=22.22.2 <23` is enforced with `engines` and `engine-strict`; 22.22.2 is the minimum required by the pinned jsdom, and CI runs both that minimum and the current Node 22.
- Rollback and deployment are handled by `deploy/cli.mjs` (ADR-003): staging and production run from verified, immutable checkouts and rollback restores the previous approved deployment. The `agent-workspace-probe` entry and other connectors are never touched.

## Intentional incompatibilities with v0.1.0 (stdio)

Observed with the exact v0.1.0 test sequence (`test/stdio.test.mjs`, "F09"):

| v0.1.0 behavior | v0.1.1 behavior (SDK v2) | Why accepted |
|---|---|---|
| `initialize` with only `protocolVersion` was accepted | Rejected with a JSON-RPC error because `capabilities` and `clientInfo` are required by the MCP specification | Claude Desktop and every SDK client send both fields. Accepting malformed handshakes is not a goal. |
| Requests before a successful `initialize` were rejected with `Not initialized` | Same policy restored: `tools/list`, `tools/call`, `resources/list`, `resources/templates/list` and `resources/read` are rejected with `-32600` "The session is not initialized." until `initialize` succeeds; `ping` is answered | The SDK itself would answer them, including `tools/call` with project data (S2-13). The gate uses the same request middleware and does not affect compliant hosts, which always initialize first. |
| Requests still running when stdin reached EOF were answered before exit | The SDK aborts in-flight handlers when the transport closes; their responses are not written | Hosts keep stdin open for the whole session. Aborting on close also stops the Claude Code subprocess promptly. |

The supported protocol versions (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`) still negotiate as before.

## View state and result correlation

The view never invents correlation identifiers. Requests it starts itself are correlated by the SDK's JSON-RPC ids plus a local generation counter: a newer request aborts the older one and late results are discarded. Host notifications (`tool-input`, `tool-result`, `tool-cancelled`) carry no identifier, so they are handled conservatively: accepted only while the host still owns the view (no user-initiated request yet) and nothing is in flight, and they follow an explicit host-request state:

| State | Entered by | Accepts |
|---|---|---|
| `initial` | view start | one unsolicited `tool-result` (hosts that send no `tool-input`), or `tool-cancelled` |
| `awaiting` | `tool-input` | one `tool-result` for the input's project (anything else is rejected as mismatched), or `tool-cancelled` |
| `closed` | a result, a cancellation, a user request, teardown or disconnection | nothing until the next `tool-input` |

Limitation: two overlapping host calls for the same project are indistinguishable, because the host supplies no request identifier; the first result after the latest `tool-input` wins. Every payload is validated against the shared strict schema (`shared/contract.mjs`) before any DOM change; any failure clears project data, the timestamp and the server version.

Lifecycle: teardown and host disconnection share one cleanup that aborts the pending tool call and display-mode request, clears timers, disconnects the resize observer and cancels a queued measurement frame. Teardown also removes DOM listeners. After teardown every DOM-mutating helper returns early, so late callbacks cannot change the interface. If the host closes or tears down the view while the handshake is completing, the view never enters the connected state (S3-04). Size reporting is implemented in the view with `app.sendSizeChanged` instead of the SDK's `setupSizeChangedNotifications`, whose disposer does not cancel an already queued animation frame.

### v0.2.0 additions (Agent Explorer)

- **Refresh cycles.** A cycle reads `workspace_monitor` and `workspace_agents` in parallel. Each part is validated with its strict schema (`shared/contract.mjs`, `shared/agents-contract.mjs`) before any DOM change. A failed part clears only that part's data; a project switch clears both. Only one cycle runs at a time, and the generation counter discards late results.
- **Follow-up read.** After an accepted host `tool-result`, the view reads `workspace_agents` for the same project without taking ownership. A new `tool-input` aborts that read.
- **Automatic refresh** (`ui/refresh.mjs`, ADR-004 section 9). It is on by default with a visible toggle and keeps at most one timer. A cycle runs every 10 seconds, but only while connected, not disposed, visible and with nothing in flight. It pauses while the document is hidden. After a cycle with a failed part it backs off to 20, 40, 80 and then 120 seconds; a success resets it. Teardown and disconnection clear the timer.
- **Ownership.** An automatic cycle takes ownership from the host like a user refresh, so later host notifications are ignored. While a host request is pending, the automatic cycle skips its turn and reschedules.
- **Stable DOM.** A same-project refresh that returns identical data leaves the DOM unchanged, which keeps focus, open selects and scroll position.
- **Agent detail.** The panel calls `workspace_agent_detail` with its own generation counter. A result for a superseded request, another agent or another project is discarded.

## Output validation

`workspace_monitor` and `workspace_info` declare strict output schemas (no undeclared keys, enumerated session states, ISO timestamps). The server parses every result with the same schema and returns only the parsed copy in both the text block and `structuredContent`; a result that fails validation is replaced by a generic `isError` result.

## Runtime hardening

- **Error sanitization.** The SDK formats some errors with caller-supplied text (argument names, tool names, resource URIs). `hardenProtocol()` in `server.mjs` installs request middleware with `Protocol.use` on `tools/call` and `resources/read` and replaces those messages with dictionary messages. `Protocol.use` is marked **experimental** in `@modelcontextprotocol/server` 2.5.0; versions are pinned exactly and `test/server.test.mjs` fails if an upgrade changes the behavior. Handler failures that are not a `WorkspaceError` are reported as "Internal server error.". The view only displays dictionary messages.
- **No protocol logging in the bundle.** The MCP Apps `PostMessageTransport` logs every message with `console.debug`. The production bundle is built with esbuild `drop: ['console', 'debugger']`.
- **Cancellation.** The tool handler forwards `ctx.mcpReq.signal` to `collect()`, which passes it to `execFile`. The SDK aborts that signal on `notifications/cancelled` and when the transport closes, so the Claude Code subprocess is terminated instead of running to its 12-second timeout.
- **Teardown.** The view creates `App` with `autoResize: false` and calls `setupSizeChangedNotifications()` itself to keep the disposer. `ui/resource-teardown` aborts pending requests, clears timers, stops the resize observer and makes the view ignore later events.
- **Host styling.** Host theme, CSS variables (`applyHostStyleVariables`) and font CSS (`applyHostFonts`) are applied on connect and on every context change.
- **Artifact containment.** Graphify artifact paths are resolved with `realpath` against the canonical project root; anything that escapes it is reported as "not verified" (`null`) and never followed. The resolved path is inspected with `lstat` and resolved again; a change between the two resolutions also yields `null`. Residual (S2-11): a swap-and-restore between the two resolutions cannot be detected; the exposure is presence/type metadata only, because no artifact is opened or read.

- **Raw argument keys (F02).** The SDK's request parsing turns an own `__proto__` key into a prototype assignment before the tool's strict schema runs, so the key silently disappeared (no prototype pollution, but a forbidden key was accepted). The same `tools/call` middleware checks `Reflect.ownKeys` of the arguments exactly as received against the allowlist in `shared/contract.mjs` and rejects anything else. No SDK fork or custom parser is involved.
- **Localization boundary (F15).** Every user-facing string, including MCP titles, descriptions, instructions, schema descriptions, session-state labels and CLI output, comes from `i18n/en.mjs`. Documented exceptions are listed at the top of that file: protocol identifiers, project names, machine-readable tokens carried as data, verbatim file names and the HTML `<title>` fallback.

Residual: the JSON-RPC `-32603` error for a malformed `initialize` is produced before any middleware runs and may include the caller's own malformed structure. It contains no local data.

## References

- https://github.com/modelcontextprotocol/ext-apps (README, `docs/quickstart.md`, server helper typings in the 2.0.4 package)
- https://github.com/modelcontextprotocol/typescript-sdk (`docs/servers/tools.md`, README for `@modelcontextprotocol/server`)
- ADR-001 (host-native, local server, replaceable UI)
