// The presentation check's deny-list (docs/assets/tools/check-presentation.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../docs/assets/tools/check-presentation.mjs', import.meta.url));

test('the deny-list matches terms that end in punctuation, keeps word boundaries for words, and never prints a term', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-denylist-'));
  try {
    const list = join(dir, 'terms.txt');
    // "Workspac" is part of a word in the README; "Agent Workspace —" appears followed by a space.
    await writeFile(list, '# comment\nWorkspac\nAgent Workspace —\n');
    const r = spawnSync(process.execPath, [script], { env: { ...process.env, PRESENTATION_DENYLIST: list }, encoding: 'utf8' });
    const output = r.stdout + r.stderr;
    assert.equal(r.status, 1);
    assert.match(output, /README\.md: contains a deny-list term #2/);
    assert.doesNotMatch(output, /deny-list term #1\b/, 'a term inside a longer word is not reported');
    assert.doesNotMatch(output, /Workspac\b|Agent Workspace —/, 'terms are never printed');
    await writeFile(list, 'Workspac\n');
    const clean = spawnSync(process.execPath, [script], { env: { ...process.env, PRESENTATION_DENYLIST: list }, encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /1 deny-list terms/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
