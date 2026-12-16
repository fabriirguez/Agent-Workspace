// English strings of the "integrations" namespace (v1.0). Merged into the dictionary
// by i18n/en.mjs; keys are addressed as "integrations.<key>". Owned by the workstream
// that builds this area; every user-facing string of it lives here.
//
// Provider names are proper nouns and are not translated.
export default Object.freeze({
  tool: {
    title: 'Agent Workspace · Integrations',
    description: 'Returns the truthful state of each provider and knowledge source on this machine: Claude Code, Codex, TRAE, ChatGPT, Graphify and Obsidian-compatible vaults. States are available, configured, connected, limited, unavailable or requires authorization, with versions, capabilities and a reason. Nothing is reported as connected without evidence. Read-only.'
  },
  providers: {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    trae: 'TRAE',
    chatgpt: 'ChatGPT'
  },
  state: {
    available: 'Available',
    configured: 'Configured',
    connected: 'Connected',
    limited: 'Limited',
    unavailable: 'Unavailable',
    'requires-authorization': 'Requires authorization'
  },
  reason: {
    'not-installed': 'Not installed on this machine.',
    'cli-found': 'The CLI is installed. It shows as connected after a task of this workspace succeeds.',
    'verified-run': 'A task run through this workspace succeeded.',
    'logged-in': 'The CLI reports a login.',
    'not-logged-in': 'The CLI reports no login. Sign in from a terminal.',
    'status-unknown': 'The CLI is installed; its login status could not be checked.',
    'observe-handoff': 'Observation through the shared hook protocol and handoff packages only. TRAE is never controlled.',
    'handoff-only': 'Handoff packages only (Markdown to paste). No API access is configured.'
  },
  capability: {
    execute: 'Runs tasks',
    review: 'Reviews',
    observe: 'Observed',
    handoff: 'Handoff',
    cancel: 'Cancellable',
    'structured-output': 'Structured results',
    knowledge: 'Knowledge'
  },
  // ---- Panel strings (frontend workstream): keep in this block -------------
  view: {
    heading: 'Integrations',
    intro: 'What this machine provides. States are checked locally; nothing is shown as connected unless it was verified.',
    refresh: 'Check again',
    empty: 'No integrations were reported.',
    unknownVersion: 'Unknown',
    none: 'None',
    state: {
      available: 'Available',
      configured: 'Configured',
      connected: 'Connected',
      limited: 'Limited',
      unavailable: 'Unavailable',
      'requires-authorization': 'Requires authorization'
    },
    stateHelp: {
      available: 'Installed and usable, not specifically configured.',
      configured: 'Enabled for at least one project by local policy.',
      connected: 'Verified working on this machine.',
      limited: 'Only part of the integration is supported.',
      unavailable: 'Not installed or not supported on this machine.',
      'requires-authorization': 'Installed, but it needs a login, a key or an owner decision.'
    },
    capability: {
      execute: 'Execute tasks',
      review: 'Review',
      observe: 'Observe sessions',
      handoff: 'Handoff packages',
      cancel: 'Cancel',
      'structured-output': 'Structured output',
      knowledge: 'Knowledge'
    },
    fields: {
      version: 'Version',
      capabilities: 'Capabilities',
      reason: 'Reason',
      projects: 'Enabled in projects',
      checked: 'Checked'
    }
  }
  // ---- End of panel strings ----------------------------------------------------
});
