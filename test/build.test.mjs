import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildUi } from '../build.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('F14: the UI builds from a checkout path containing spaces and non-ASCII characters', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'aw build '));
  const root = join(parent, 'Agent Workspace ü');
  try {
    for (const dir of ['ui', 'i18n', 'shared']) await cp(join(repo, dir), join(root, dir), { recursive: true });
    await cp(join(repo, 'package.json'), join(root, 'package.json'));
    await symlink(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir');
    const { version } = await buildUi({ root: pathToFileURL(root + '/') });
    const html = await readFile(join(root, 'dist', 'monitor.html'), 'utf8');
    assert.match(html, /<html lang="en">/);
    assert(html.includes(`"${version}"`));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('F14: build fails loudly when the template marker is missing', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'aw build '));
  const root = join(parent, 'broken');
  try {
    for (const dir of ['ui', 'i18n', 'shared']) await cp(join(repo, dir), join(root, dir), { recursive: true });
    await cp(join(repo, 'package.json'), join(root, 'package.json'));
    await writeFile(join(root, 'ui', 'monitor.html'), '<!doctype html><html lang="en"></html>');
    await assert.rejects(buildUi({ root: pathToFileURL(root + '/') }), /APP_SCRIPT/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
