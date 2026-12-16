// Minimal explicit environments for provider CLIs. Nothing is inherited from
// the server process (which runs inside Claude Desktop and may carry its own
// variables); only what the CLIs need to find the user's installation and
// login is set.
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function user() {
  try { return userInfo().username; } catch { return process.env.USER ?? ''; }
}

/** Base environment: home, user, locale, temporary directory and a fixed PATH. */
export function baseEnv(home, extraPath = []) {
  const name = user();
  return {
    HOME: home,
    USER: name,
    LOGNAME: name,
    PATH: [...new Set([...extraPath, ...SYSTEM_PATH])].join(':'),
    LANG: 'en_US.UTF-8',
    TMPDIR: tmpdir(),
    TERM: 'dumb',
    NO_COLOR: '1'
  };
}

/** Claude Code: its own bin directory first; no automatic update from a task. */
export const claudeEnv = home => ({ ...baseEnv(home, [join(home, '.local/bin')]), DISABLE_AUTOUPDATER: '1' });

/**
 * Codex: the CLI launcher is a Node script ("#!/usr/bin/env node"), so the
 * directory of the Node binary running this server comes first.
 */
export const codexEnv = home => baseEnv(home, [dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin']);
