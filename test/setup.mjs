// Imported by every test process: every default that would read the user's
// ~/.agent-workspace (registry, event data) points at a private temporary
// root, so tests never depend on or touch the real configuration. The root
// registers the synthetic sample projects, as an owner would after the first
// run; tests of the first run itself use their own empty roots.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleConfig } from './fixtures/sample-projects.mjs';

if (!process.env.AGENT_WORKSPACE_ROOT) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aw-test-root-')));
  mkdirSync(join(root, 'config'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'config', 'workspace.json'), JSON.stringify(sampleConfig(), null, 2) + '\n', { mode: 0o600 });
  process.env.AGENT_WORKSPACE_ROOT = root;
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
}
