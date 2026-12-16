#!/usr/bin/env node
// Local administration of the Agent Workspace configuration and memory:
// projects, task and provider policies, vaults, profiles, export, import and
// memory export or deletion. Never exposed through MCP; nothing here is
// reachable from Claude Desktop. Output comes from the dictionary; --json
// prints the result object instead.
//
// Root: AGENT_WORKSPACE_ROOT (absolute) or ~/.agent-workspace.
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { appInfo } from '../core.mjs';
import { t } from '../i18n/en.mjs';
import { defaultRoot } from '../workspace/paths.mjs';
import { AdminError, adminFailure, createAdmin } from './commands.mjs';

const COMMANDS = new Set([
  'projects list', 'projects check', 'projects add', 'projects update', 'projects activate', 'projects deactivate',
  'policy show', 'policy set', 'vault set', 'vault clear', 'profiles list', 'export', 'import', 'memory export', 'memory delete'
]);
const SINGLE = new Set(['export', 'import']);

let values;
let positionals;
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: 'boolean', default: false },
      project: { type: 'string' },
      id: { type: 'string' },
      label: { type: 'string' },
      description: { type: 'string' },
      root: { type: 'string', multiple: true },
      inactive: { type: 'boolean', default: false },
      graphify: { type: 'string' },
      'retention-days': { type: 'string' },
      'write-tasks': { type: 'string' },
      'read-only-tasks': { type: 'string' },
      codex: { type: 'string' },
      'codex-data-sharing': { type: 'string' },
      confirm: { type: 'string' },
      path: { type: 'string' },
      scopes: { type: 'string' },
      out: { type: 'string' },
      file: { type: 'string' },
      apply: { type: 'boolean', default: false }
    }
  }));
} catch {
  console.error(t('settings.admin.errors.badArguments'));
  console.error(t('settings.admin.usage'));
  process.exit(1);
}

const [group, action] = positionals;
const command = SINGLE.has(group) ? group : `${group} ${action}`;
const extra = positionals.length > (SINGLE.has(group) ? 1 : 2);
if (group === undefined || group === 'help' || !COMMANDS.has(command) || extra) {
  console.log(t('settings.admin.usage'));
  process.exit(group === undefined || group === 'help' ? 0 : 1);
}

const admin = createAdmin({ root: defaultRoot(), home: homedir(), appMeta: { name: appInfo.name, version: appInfo.version } });
try {
  const { result, lines, exitCode = 0 } = await admin[command](values);
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else for (const line of lines) console.log(line);
  process.exitCode = exitCode;
} catch (e) {
  const failure = e instanceof AdminError ? e : adminFailure(e);
  for (const line of failure.lines) console.error(line);
  console.error(failure.message);
  process.exitCode = 1;
}
