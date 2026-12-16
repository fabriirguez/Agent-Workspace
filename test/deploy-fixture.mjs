// Temporary source repositories and Claude Desktop configurations for the
// deployment tests. Nothing here touches the real configuration.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
export const gitIn = (cwd, ...args) => exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).then(r => r.stdout.trim());

const BUILD = await readFile(new URL('./fixtures/release-build.mjs', import.meta.url), 'utf8');

export async function makeWorkspace() {
  const base = await mkdtemp(join(tmpdir(), 'aw-deploy-'));
  const source = join(base, 'dev repo');
  const root = join(base, 'deployments');
  const configPath = join(base, 'Claude', 'claude_desktop_config.json');
  await mkdir(source, { recursive: true });
  await gitIn(source, 'init', '-q', '-b', 'main');
  const commitVersion = async (version, message, { engines = '>=22 <23' } = {}) => {
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'agent-workspace', version, type: 'module', engines: { node: engines }, dependencies: { 'fixture-dep': '1.0.0' } }) + '\n');
    await writeFile(join(source, 'server.mjs'), `import 'fixture-dep';\nimport 'fixture-dep/extra';\n// fixture server ${version}\n`);
    await writeFile(join(source, 'build.mjs'), BUILD);
    await writeFile(join(source, '.gitignore'), 'dist/\nnode_modules/\n');
    await gitIn(source, 'add', '-A');
    await gitIn(source, 'commit', '-q', '-m', message);
    return gitIn(source, 'rev-parse', 'HEAD');
  };
  // A dependency-free release in the v0.1.0 layout: static monitor.html, no build.
  const commitLegacy = async (version, message) => {
    await gitIn(source, 'rm', '-q', '--ignore-unmatch', 'build.mjs');
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'agent-workspace', version, type: 'module', engines: { node: '>=22 <23' } }) + '\n');
    await writeFile(join(source, 'server.mjs'), `import { readFileSync } from 'node:fs';\n// legacy server ${version}\n`);
    await writeFile(join(source, 'monitor.html'), `<html>legacy ${version}</html>\n`);
    await gitIn(source, 'add', '-A');
    await gitIn(source, 'commit', '-q', '-m', message);
    return gitIn(source, 'rev-parse', 'HEAD');
  };
  const A = await commitVersion('1.0.0', 'release A');
  const B = await commitVersion('1.1.0', 'release B');
  const legacy = { command: '/usr/local/bin/node', args: ['/legacy/dev/Agent-Workspace/server.mjs'] };
  const original = {
    theme: 'dark',
    mcpServers: {
      existing: { command: 'existing', args: [], env: { TOKEN: 'do-not-touch' } },
      'agent-workspace-probe': { command: 'old', args: ['/probe/server.mjs'] },
      'agent-workspace': legacy
    }
  };
  await mkdir(join(base, 'Claude'), { recursive: true });
  await writeFile(configPath, JSON.stringify(original, null, 2));
  const readConfigFile = async () => JSON.parse(await readFile(configPath, 'utf8'));
  return { base, source, root, configPath, A, B, legacy, original, readConfigFile, commitVersion, commitLegacy };
}

export function unrelated(config) {
  const { 'agent-workspace': _p, 'agent-workspace-staging': _s, ...rest } = config.mcpServers;
  return { theme: config.theme, rest };
}
