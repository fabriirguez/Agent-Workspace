// Serializes deployment operations. This only coordinates instances of this
// tool; it does not stop other programs from editing the same files.
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DeployError } from './errors.mjs';

export async function withLock(root, fn) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, '.deploy.lock');
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw new DeployError('deploy.errors.locked', { file });
    throw e;
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    await handle.close();
    handle = undefined;
    return await fn();
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(file, { force: true });
  }
}
