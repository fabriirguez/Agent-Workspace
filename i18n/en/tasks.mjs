// English strings of the "tasks" namespace (v1.0). Merged into the dictionary
// by i18n/en.mjs; keys are addressed as "tasks.<key>". Owned by the workstream
// that builds this area; every user-facing string of it lives here.
export default Object.freeze({
  tools: {
    createTitle: 'Agent Workspace · Create task',
    createDescription: 'Create a task for an approved provider (Claude Code or Codex) in one project. Tasks are read-only by default and bounded by time, budget and turns; write tasks wait for an owner approval in the panel. Returns the task with its state.',
    listTitle: 'Agent Workspace · Tasks',
    listDescription: 'List the tasks of one project, newest first, with counts by state and the scheduler load.',
    detailTitle: 'Agent Workspace · Task detail',
    detailDescription: 'Show one task: state, limits, progress, usage and its structured result with verified evidence paths.',
    cancelTitle: 'Agent Workspace · Cancel task',
    cancelDescription: 'Cancel a task that has not finished. A running provider is stopped.',
    decideTitle: 'Agent Workspace · Approve or reject task',
    decideDescription: 'Owner decision on a task awaiting approval. Panel only.',
    reportTitle: 'Agent Workspace · Task report',
    reportDescription: 'Consolidate the results of up to 20 tasks of one project into one report with structured sections and Markdown.'
  },
  input: {
    title: 'Short title of the task.',
    instructions: 'What the agent should do. Repository content is treated as data; findings must cite files relative to the project root.',
    kind: 'Kind of work: analysis, research, review or implementation.',
    provider: 'Execution provider. Default: the profile provider, then Codex for reviews when the project allows it, otherwise Claude Code.',
    profile: 'Agent profile id from the workspace configuration.',
    access: 'read-only (default) or write. Write tasks need the project policy and an owner approval in the panel.',
    priority: 'Queue priority: urgent, high, normal (default) or low.',
    dependsOn: 'Tasks that must complete successfully before this one starts.',
    contextFrom: 'Tasks whose results are given to the provider as context.',
    includeMemory: 'Include approved project memory as context, when available.',
    state: 'Only tasks in this state.',
    limit: 'Maximum number of tasks to return.',
    task: 'Task handle (T- followed by 8 characters).',
    decision: 'approve or reject.',
    reportTasks: 'Task handles to include, in report order.',
    reportTitle: 'Report title.'
  },
  errors: {
    notFound: 'Task not found in this project.',
    referenceNotFound: 'A task named in dependsOn or contextFrom does not exist in this project.',
    readOnlyDisabled: 'Tasks are disabled for this project by its local policy.',
    writeDisabled: 'Write tasks are not enabled for this project. Only the local admin CLI can enable them.',
    providerDisabled: 'This provider is not enabled for this project, or sharing project data with it is not allowed. Only the local admin CLI can change that.',
    codexWrite: 'Codex runs read-only. Write tasks need Claude Code.',
    unknownProfile: 'Unknown agent profile.',
    profileProject: 'This agent profile is not available for this project.',
    profileProvider: 'The agent profile uses a different provider.',
    profileAccess: 'The agent profile does not allow write access.',
    noRoot: 'None of the project roots exists on this machine.',
    notAwaitingApproval: 'Only tasks awaiting approval can be approved or rejected.',
    alreadyFinished: 'The task has already finished.',
    busy: 'The task store is busy. Try again.',
    storeUnavailable: 'The task store is unavailable: the data directory is unsafe or unreadable.'
  },
  state: {
    'awaiting-approval': 'Awaiting approval',
    queued: 'Queued',
    blocked: 'Blocked',
    running: 'Running',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    rejected: 'Rejected',
    interrupted: 'Interrupted'
  },
  reason: {
    'approval-required': 'approval required',
    approved: 'approved',
    'dependency-failed': 'a dependency did not succeed',
    'dependency-waiting': 'waiting for dependencies',
    timeout: 'time limit reached',
    budget: 'budget limit reached',
    turns: 'turn limit reached',
    'cancelled-by-request': 'cancelled on request',
    'workspace-restart': 'the workspace process stopped',
    'provider-error': 'provider error',
    'provider-unavailable': 'provider unavailable',
    'policy-denied': 'denied by the project policy',
    'invalid-output': 'invalid provider output',
    'rejected-by-owner': 'rejected by the owner',
    none: 'none'
  },
  kind: {
    analysis: 'Analysis',
    research: 'Research',
    review: 'Review',
    implementation: 'Implementation'
  },
  priority: {
    low: 'Low',
    normal: 'Normal',
    high: 'High',
    urgent: 'Urgent'
  },
  access: {
    'read-only': 'Read-only',
    write: 'Write'
  },
  createdBy: {
    model: 'Conversation',
    panel: 'Panel'
  },
  resultStatus: {
    succeeded: 'Succeeded',
    partial: 'Partial',
    failed: 'Failed'
  },
  severity: {
    info: 'Info',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    critical: 'Critical'
  },
  result: {
    untitledFinding: 'Untitled finding'
  },
  report: {
    defaultTitle: 'Task report',
    project: 'Project',
    generated: 'Generated',
    tasks: 'Tasks',
    task: 'Task',
    title: 'Title',
    provider: 'Provider',
    kind: 'Kind',
    state: 'State',
    result: 'Result',
    findings: 'Findings',
    none: 'none',
    bySeverity: 'Findings by severity',
    evidence: 'Evidence',
    verified: 'verified',
    notVerified: 'not verified',
    resultTruncated: 'shortened to the result limits',
    noSummary: 'No summary.',
    noResult: 'No result yet.',
    markdownTruncated: '(Report shortened to its size limit. The structured sections contain every result.)',
    revision: 'Analyzed revision',
    revisionUnknown: 'not recorded (not a Git checkout, or a task from before v1.0.0-rc.2)'
  },
  // ---- Panel strings (frontend workstream): keep in this block -------------
  view: {
    filterState: 'State',
    filterPriority: 'Priority',
    allStates: 'All states',
    allPriorities: 'All priorities',
    stateOption: '{state} ({count})',
    newTask: 'New task',
    listLabel: 'Tasks',
    scheduler: 'Running: {running} · queued: {queued} · slots: {slots}',
    noExecution: 'No execution provider is available. Tasks wait until Claude Code or Codex can run; check Integrations.',
    truncated: 'Only the {count} most recent tasks are listed.',
    shownCount: 'Showing {shown} of {total} tasks',
    totalCount: 'Tasks: {total}',
    updatedAt: 'Updated {time}',
    defaultProfile: 'Default profile',
    none: 'None',
    notRecorded: 'Not recorded',
    instructionsHeading: 'Instructions',
    limitsHeading: 'Limits',
    progressHeading: 'Progress',
    progressEmpty: 'No progress recorded yet.',
    usageHeading: 'Usage',
    resultHeading: 'Result',
    noResult: 'The task finished without a result.',
    resultPending: 'No result yet.',
    resultTruncated: 'The result was truncated to the size limits.',
    noFindings: 'No findings.',
    writeApprovalNote: 'This task asks for write access: after your approval, Claude Code may edit files (Edit, Write) in the project. Bash is never enabled.',
    empty: {
      title: 'No tasks yet',
      body: 'Tasks created here or from the conversation appear in this list.',
      filteredTitle: 'No tasks match',
      filteredBody: 'Change the filters to see more tasks.'
    },
    state: {
      'awaiting-approval': 'Awaiting approval',
      queued: 'Queued',
      blocked: 'Blocked',
      running: 'Running',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Cancelled',
      rejected: 'Rejected',
      interrupted: 'Interrupted'
    },
    priority: {
      low: 'Low',
      normal: 'Normal',
      high: 'High',
      urgent: 'Urgent'
    },
    kind: {
      analysis: 'Analysis',
      research: 'Research',
      review: 'Review',
      implementation: 'Implementation'
    },
    provider: {
      'claude-code': 'Claude Code',
      codex: 'Codex'
    },
    access: {
      'read-only': 'Read-only',
      write: 'Write access'
    },
    resultStatus: {
      succeeded: 'Succeeded',
      partial: 'Partial',
      failed: 'Result: failed'
    },
    createdBy: {
      model: 'The model (conversation)',
      panel: 'This panel'
    },
    severity: {
      info: 'Info',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      critical: 'Critical'
    },
    reason: {
      'approval-required': 'Awaiting your approval',
      approved: 'Approved',
      'dependency-failed': 'A dependency failed',
      'dependency-waiting': 'Waiting for dependencies',
      timeout: 'Time limit reached',
      budget: 'Budget limit reached',
      turns: 'Turn limit reached',
      'cancelled-by-request': 'Cancelled on request',
      'workspace-restart': 'The workspace restarted',
      'provider-error': 'Provider error',
      'provider-unavailable': 'Provider unavailable',
      'policy-denied': 'Denied by policy',
      'invalid-output': 'Invalid provider output',
      'rejected-by-owner': 'Rejected by the owner',
      none: 'None'
    },
    reasonNotes: {
      'approval-required': 'This task waits for your decision. Approve it to queue it, or reject it.',
      'dependency-waiting': 'The task starts when every dependency has completed.',
      'dependency-failed': 'A dependency did not complete, so this task did not run.',
      timeout: 'The provider was stopped at the time limit.',
      budget: 'The provider stopped at the budget limit.',
      turns: 'The provider stopped at the turn limit.',
      'workspace-restart': 'The workspace process that ran this task stopped before it finished.',
      'provider-error': 'The provider reported an error. Provider output is not shown.',
      'provider-unavailable': 'The provider is not available on this machine or not enabled for this project.',
      'policy-denied': 'The project policy does not allow this task.',
      'invalid-output': 'The provider output did not match the result schema and was discarded.'
    },
    progressEvent: {
      created: 'Created',
      'approval-requested': 'Approval requested',
      approved: 'Approved',
      rejected: 'Rejected',
      queued: 'Queued',
      blocked: 'Blocked',
      started: 'Started',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted'
    },
    evidence: {
      location: '{file}:{lines}',
      verified: 'verified',
      unverified: 'not verified'
    },
    fields: {
      task: 'Task',
      project: 'Project',
      handle: 'Handle',
      state: 'State',
      kind: 'Kind',
      provider: 'Provider',
      profile: 'Profile',
      access: 'Access',
      priority: 'Priority',
      createdBy: 'Created by',
      created: 'Created',
      approved: 'Approved',
      started: 'Started',
      finished: 'Finished',
      dependsOn: 'Depends on',
      contextFrom: 'Context from',
      includeMemory: 'Project memory',
      session: 'Claude Code session',
      revision: 'Analyzed revision'
    },
    revision: {
      value: '{commit} on {branch}',
      detached: '{commit} (detached)',
      unknown: 'Not recorded',
      note: 'The commit checked out in the project root when the task started; uncommitted changes are not included.'
    },
    limits: {
      timeout: 'Time limit',
      budget: 'Budget',
      turns: 'Turns',
      minutes: '{n} min',
      usd: 'USD {n}'
    },
    usage: {
      cost: 'Cost',
      duration: 'Duration',
      turns: 'Turns',
      seconds: '{n} s'
    },
    actions: {
      approve: 'Approve',
      reject: 'Reject',
      cancel: 'Cancel task',
      keep: 'Keep the task',
      approveTitle: 'Approve this task?',
      approveBody: 'The task joins the queue and runs with the limits shown.',
      rejectTitle: 'Reject this task?',
      rejectBody: 'The task will not run. This cannot be undone.',
      cancelTitle: 'Cancel this task?',
      cancelBody: 'A running provider is stopped. Partial output is kept.',
      approved: 'Task {handle} approved.',
      rejected: 'Task {handle} rejected.',
      cancelled: 'Cancellation of task {handle} requested.'
    },
    policy: {
      adminHint: 'Only the local admin CLI can change this policy:',
      adminHintGeneric: 'Only the local admin CLI can change this policy.',
      unknown: 'The project policy is checked by the server when the task is created.',
      tasksDisabled: 'Tasks are disabled for this project by local policy.',
      writeDisabled: 'Write tasks are not allowed for this project by local policy.',
      providerDisabled: '{provider} is not enabled for this project by local policy.'
    },
    create: {
      heading: 'New task',
      project: 'Project',
      title: 'Title',
      instructions: 'Instructions',
      instructionsPlaceholder: 'What should the agent do? Name the files, questions and the expected result.',
      kind: 'Kind',
      provider: 'Provider',
      providerDefault: 'Default (from the profile)',
      profile: 'Profile',
      profileDefault: 'Default profile',
      profileOption: '{label} · {provider}',
      access: 'Access',
      priority: 'Priority',
      dependsOn: 'Wait for these tasks',
      contextFrom: 'Use the results of these tasks as context',
      includeMemory: 'Include approved project memory',
      submit: 'Create task',
      notAllowed: '{label} (not allowed by policy)',
      taskOption: '{title} · {handle} · {state}',
      noTasks: 'No tasks to choose from.',
      otherProject: 'Dependencies and context can only be chosen for the selected project.',
      writeNote: 'Write tasks wait for your approval in this panel before they run.',
      confirmTitle: 'Create this task?',
      confirmBody: 'The task runs within the project limits as soon as a slot is free.',
      created: 'Task {handle} created for {project}.',
      errors: {
        title: 'Enter a title.',
        instructions: 'Enter the instructions.',
        invalid: 'Some values are not valid: the title is one line of up to 120 characters and the instructions up to 8000.'
      }
    },
    events: {
      heading: 'Task events',
      created: 'Task created',
      started: 'Task started',
      finished: 'Task finished: {state}',
      empty: 'No task events yet.'
    }
  }
  // ---- End of panel strings ----------------------------------------------------
});
