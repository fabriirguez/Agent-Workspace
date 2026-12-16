// English strings of the "shell" namespace (v1.0). Merged into the dictionary
// by i18n/en.mjs; keys are addressed as "shell.<key>". Owned by the workstream
// that builds this area; every user-facing string of it lives here.
export default Object.freeze({
  nav: {
    approvalsBadge: '{count} awaiting approval',
    proposalsBadge: '{count} memory proposals pending'
  },
  capability: {
    checkingTitle: 'Checking server capabilities…',
    checkingBody: 'The panel is asking the Agent Workspace server which features it provides.',
    errorTitle: 'Server capabilities could not be read',
    errorBody: 'Press Refresh to try again.',
    unavailableTitle: '{feature} is not available',
    unavailableBody: 'This Agent Workspace server does not provide this feature. It appears here once the server is updated.',
    disconnectedTitle: 'Not connected',
    disconnectedBody: 'Data is shown only while the panel is connected to the host.'
  },
  features: {
    tasks: 'Task orchestration',
    knowledge: 'Project knowledge',
    vault: 'The vault browser',
    memory: 'Project memory',
    reports: 'Task reports',
    handoff: 'Handoff packages',
    integrations: 'Integrations',
    settings: 'Workspace settings'
  },
  state: {
    loadingTitle: 'Loading…',
    loadingBody: 'Reading data for the selected project.',
    errorTitle: 'Could not load this data',
    idleTitle: 'No data yet',
    idleBody: 'Data loads with the next refresh.'
  },
  dialog: {
    cancel: 'Cancel',
    confirm: 'Confirm'
  },
  actions: {
    more: 'Show more',
    copy: 'Copy',
    copyLabel: 'Text to copy',
    copied: 'Copied to the clipboard.',
    copyFallback: 'The clipboard is not available here. Open "Show the text to copy"; the text is then selected for Cmd+C or Ctrl+C.',
    copyShow: 'Show the text to copy',
    download: 'Download',
    downloadRequested: 'Download of {file} requested from the host.',
    downloadDenied: 'The host denied or cancelled the download.',
    noDownload: 'This host does not support downloads; use Copy instead.'
  },
  status: {
    partFailed: '{part}: {message}'
  },
  overview: {
    summaryHeading: 'Command center',
    tasksHeading: 'Tasks',
    providersHeading: 'Providers',
    unavailable: 'Not available on this server',
    stateCount: '{state}: {count}',
    metrics: {
      agentsRunning: 'Agents running',
      tasksRunning: 'Tasks running',
      tasksWaiting: 'Tasks queued or blocked',
      approvals: 'Awaiting approval',
      proposals: 'Memory proposals'
    },
    onboarding: {
      title: 'Register your first project',
      body: 'Agent Workspace works on one project at a time: a folder under your home directory, such as a repository checkout. No project is registered yet.',
      add: 'Add a project',
      cli: 'Or, in a terminal, from the Agent Workspace folder:',
      command: 'npm run admin -- projects add --id my-app --label "My App" --root Projects/my-app'
    },
    actions: {
      newTask: 'New task',
      reviewApprovals: 'Review approvals ({count})',
      reviewProposals: 'Review memory proposals ({count})',
      openTasks: 'Open tasks',
      openKnowledge: 'Open knowledge',
      openIntegrations: 'Check integrations'
    }
  },
  theme: {
    system: 'Follow the host',
    light: 'Light',
    dark: 'Dark'
  },
  units: {
    bytes: '{n} B',
    kib: '{n} KiB',
    mib: '{n} MiB'
  },
  yes: 'Yes',
  no: 'No'
});
