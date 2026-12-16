// Analyzed revision of a task (v1.0 host acceptance): the commit of the project
// root, read from Git metadata without running git.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRevision } from '../workspace/revision.mjs';

const A = 'a'.repeat(40);
const B = '0123456789abcdef0123456789abcdef01234567';
const sandbox = () => realpathSync(mkdtempSync(join(tmpdir(), 'aw-rev-')));
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

test('plain repositories: branch refs, packed refs and detached heads', () => {
  const dir = sandbox();
  try {
    const loose = join(dir, 'loose');
    put(join(loose, '.git/HEAD'), 'ref: refs/heads/main\n');
    put(join(loose, '.git/refs/heads/main'), `${A}\n`);
    assert.deepEqual(readRevision(loose), { commit: A, branch: 'main' });

    const packed = join(dir, 'packed');
    put(join(packed, '.git/HEAD'), 'ref: refs/heads/feature/x\n');
    put(join(packed, '.git/packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${A} refs/heads/other\n${B} refs/heads/feature/x\n`);
    assert.deepEqual(readRevision(packed), { commit: B, branch: 'feature/x' });

    const detached = join(dir, 'detached');
    put(join(detached, '.git/HEAD'), `${B}\n`);
    assert.deepEqual(readRevision(detached), { commit: B, branch: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('linked worktrees resolve HEAD in their own git dir and refs in the common dir', () => {
  const dir = sandbox();
  try {
    const main = join(dir, 'main');
    put(join(main, '.git/HEAD'), 'ref: refs/heads/main\n');
    put(join(main, '.git/refs/heads/main'), `${A}\n`);
    put(join(main, '.git/refs/heads/feature/v1'), `${B}\n`);
    put(join(main, '.git/worktrees/wt/HEAD'), 'ref: refs/heads/feature/v1\n');
    put(join(main, '.git/worktrees/wt/commondir'), '../..\n');
    const wt = join(dir, 'wt');
    put(join(wt, '.git'), `gitdir: ${join(main, '.git/worktrees/wt')}\n`);
    assert.deepEqual(readRevision(wt), { commit: B, branch: 'feature/v1' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('anything else gives null: no repository, unborn or invalid branches, malformed or oversized files', () => {
  const dir = sandbox();
  try {
    assert.equal(readRevision(join(dir, 'missing')), null);
    mkdirSync(join(dir, 'plain'));
    assert.equal(readRevision(join(dir, 'plain')), null, 'not a Git checkout');
    const cases = {
      unborn: ['ref: refs/heads/main\n', null],
      dotdot: ['ref: refs/heads/../../../../etc/passwd\n', `${A}\n`],
      garbage: ['not a ref\n', null],
      short: ['abc123\n', null]
    };
    for (const [name, [head, ref]] of Object.entries(cases)) {
      put(join(dir, name, '.git/HEAD'), head);
      if (ref) put(join(dir, name, '.git/refs/heads/main'), ref);
      assert.equal(readRevision(join(dir, name)), null, name);
    }
    put(join(dir, 'big/.git/HEAD'), `${A}\n${' '.repeat(70 * 1024)}`);
    assert.equal(readRevision(join(dir, 'big')), null, 'oversized HEAD');
    put(join(dir, 'badgitfile/.git'), 'nothing here\n');
    assert.equal(readRevision(join(dir, 'badgitfile')), null, 'a .git file without gitdir');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('matches git on this checkout (plain clone in CI, linked worktree in development)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  let expected;
  try { expected = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(); } catch { return; }
  assert.equal(readRevision(root)?.commit, expected);
});
