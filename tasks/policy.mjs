// Local policy checks for tasks (ADR-005, "Approvals and policy").
//
// The project configuration comes from the registry, which only the local
// admin CLI (write tasks, provider enablement, data sharing) and app-only
// panel tools can change. The same checks run when a task is created, when
// the owner approves it and again right before it starts, so a policy that was
// narrowed in the meantime always wins.
import { EXECUTION_PROVIDERS } from '../shared/workspace-contract.mjs';

/** The provider may receive this project's tasks: enabled and data sharing allowed. */
export function providerAllowed(projectConfig, provider) {
  if (!EXECUTION_PROVIDERS.includes(provider)) return false;
  const p = projectConfig?.providers?.[provider];
  return p?.enabled === true && p?.dataSharing === true;
}

/**
 * Null when the project policy allows a task of this provider and access;
 * otherwise a code: 'read-only-disabled', 'write-disabled', 'provider-disabled'
 * or 'codex-write'. Write tasks additionally need the owner's approval, which
 * is checked separately (awaiting-approval state, approvedAt).
 */
export function policyDenial(projectConfig, { provider, access }) {
  const policy = projectConfig?.policy;
  if (!policy) return 'provider-disabled';
  if (access === 'write') {
    if (policy.writeTasks !== true) return 'write-disabled';
    if (provider !== 'claude-code') return 'codex-write';
  } else if (policy.readOnlyTasks !== true) {
    return 'read-only-disabled';
  }
  if (!providerAllowed(projectConfig, provider)) return 'provider-disabled';
  return null;
}

/** Null when a task may start now: policy plus, for write tasks, a recorded approval. */
export function startDenial(projectConfig, task) {
  const denial = policyDenial(projectConfig, task);
  if (denial) return denial;
  if (task.access === 'write' && typeof task.approvedAt !== 'string') return 'approval-missing';
  return null;
}
