// Location of the Agent Workspace root (configuration, data, ledgers).
// Dependency-free: used by the hook collector as well.
//
// Default: ~/.agent-workspace. AGENT_WORKSPACE_ROOT (an absolute path)
// overrides it, for portable installations and isolated tests.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function defaultRoot(home = homedir()) {
  const override = process.env.AGENT_WORKSPACE_ROOT;
  return override && isAbsolute(override) ? override : join(home, '.agent-workspace');
}

export const configFile = root => join(root, 'config', 'workspace.json');
