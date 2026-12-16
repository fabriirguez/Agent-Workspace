import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * Environment for git. Every inherited GIT_* variable is removed (S2-02), and
 * system and global configuration are ignored (S3-01), so no executable
 * setting from outside the trusted source repository applies.
 */
export function gitEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) if (!key.startsWith('GIT_')) env[key] = value;
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

// Overrides for repository-level settings that can execute commands or change
// what git reports (S3-01). Git is only ever run in the trusted source
// repository and in fresh temporary clones, never in an existing release.
export const GIT_HARDENING = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=always'
]);

/** Runs git with fixed arguments, no shell, prompts disabled, hardened config. */
export async function git(args, { cwd, timeout = 60000, encoding = 'utf8' } = {}) {
  const { stdout } = await exec('git', [...GIT_HARDENING, ...args], {
    cwd,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    encoding,
    env: gitEnv()
  });
  return stdout;
}
