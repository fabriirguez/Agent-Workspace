// The commit a project root has checked out, read from its Git metadata
// without running git (the rule deployed releases follow too). Each task
// records it when it starts, so reports name the revision that was analyzed.
// Plain repositories and linked worktrees (a ".git" file with "gitdir:") are
// supported; anything else, an unborn branch or an unreadable ref gives null.
// Uncommitted changes in the working tree are not visible here.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REVISION_BRANCH, REVISION_COMMIT } from '../shared/tasks-contract.mjs';

const SMALL_MAX = 64 * 1024;          // HEAD, refs, gitdir and commondir files
const PACKED_MAX = 4 * 1024 * 1024;   // packed-refs

function small(file, max = SMALL_MAX) {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function gitDirs(root) {
  const dotGit = join(root, '.git');
  let st;
  try { st = lstatSync(dotGit); } catch { return null; }
  let gitDir;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else if (st.isFile()) {
    const m = /^gitdir: (.+)$/m.exec(small(dotGit) ?? '');
    if (!m) return null;
    gitDir = resolve(root, m[1].trim());
  } else {
    return null;
  }
  const common = (small(join(gitDir, 'commondir')) ?? '').trim();
  return { gitDir, commonDir: common ? resolve(gitDir, common) : gitDir };
}

function resolveRef({ gitDir, commonDir }, ref) {
  for (const dir of new Set([gitDir, commonDir])) {
    const value = (small(join(dir, ref)) ?? '').trim();
    if (REVISION_COMMIT.test(value)) return value;
  }
  for (const line of (small(join(commonDir, 'packed-refs'), PACKED_MAX) ?? '').split('\n')) {
    const [sha, name] = line.trim().split(' ');
    if (name === ref && REVISION_COMMIT.test(sha)) return sha;
  }
  return null;
}

/** { commit, branch } of the root's checkout (branch null when detached), or null. */
export function readRevision(root) {
  const dirs = gitDirs(root);
  if (!dirs) return null;
  const head = (small(join(dirs.gitDir, 'HEAD')) ?? '').trim();
  if (REVISION_COMMIT.test(head)) return { commit: head, branch: null };
  const m = /^ref: (refs\/heads\/(.+))$/.exec(head);
  if (!m || m[2].split('/').includes('..') || !REVISION_BRANCH.test(m[2])) return null;
  const commit = resolveRef(dirs, m[1]);
  return commit ? { commit, branch: m[2] } : null;
}
