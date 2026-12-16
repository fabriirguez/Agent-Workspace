// Synthetic projects for the test suite. A new installation has no project
// (shared/projects.mjs); tests run against this explicitly registered sample,
// as an owner would after the first run. The names are fictitious.
import { BUILTIN_AGENT_PROFILES } from '../../shared/workspace-contract.mjs';
export const SAMPLE_PROJECTS = Object.freeze([
  Object.freeze({ id: 'woodland', label: 'Woodland', roots: Object.freeze(['Projects/woodland']) }),
  Object.freeze({ id: 'airlock', label: 'Airlock Lab', roots: Object.freeze(['Projects/Airlock-Lab']) }),
  Object.freeze({ id: 'smithy', label: 'Smithy', roots: Object.freeze(['Smithy']) }),
  Object.freeze({ id: 'agent-workspace', label: 'Agent Workspace', roots: Object.freeze(['Projects/Agent-Workspace', 'Projects/Agent-Workspace-dev']) })
]);
export const SAMPLE_DEFAULT = 'woodland';

/** A workspace.json registering the sample projects. */
export function sampleConfig() {
  return {
    schema: 1,
    projects: SAMPLE_PROJECTS.map(p => ({ id: p.id, label: p.label, roots: [...p.roots] })),
    agentProfiles: BUILTIN_AGENT_PROFILES.map(p => ({ ...p })),
    preferences: { defaultProject: SAMPLE_DEFAULT }
  };
}
