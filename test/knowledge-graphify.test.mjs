import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activeRefreshes, createDetector, createRefresher, detectGraphify, graphifyCandidates, graphifyEnv, MINIMAL_PATH, runGraphifyUpdate
} from '../knowledge/graphify-cli.mjs';
import { makeStub, readLog, tempDir, writeGraph } from './fixtures/knowledge/helpers.mjs';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// macOS adds __CF_USER_TEXT_ENCODING to every process environment by itself.
const envKeys = env => Object.keys(env).filter(k => !k.startsWith('__CF_')).sort();
const SECRETS = { ANTHROPIC_API_KEY: 'sk-ant-secret', OPENAI_API_KEY: 'sk-secret', GEMINI_API_KEY: 'g', GOOGLE_API_KEY: 'g', GRAPHIFY_VIZ_NODE_LIMIT: '0', GRAPHIFY_FORCE: '1', LANG: 'en_US.UTF-8' };

test('candidates: fixed list, GRAPHIFY_BIN first only when absolute', () => {
  const base = ['/h/.graphify-venv/bin/graphify', '/h/.local/bin/graphify', '/opt/homebrew/bin/graphify', '/usr/local/bin/graphify'];
  assert.deepEqual(graphifyCandidates('/h', {}), base);
  assert.deepEqual(graphifyCandidates('/h', { GRAPHIFY_BIN: '/custom/graphify' }), ['/custom/graphify', ...base]);
  for (const bad of ['graphify', './bin/graphify', '', '/x\n/y', 42]) assert.deepEqual(graphifyCandidates('/h', { GRAPHIFY_BIN: bad }), base);
});

test('environment allowlist: HOME, a minimal PATH, LANG and TMPDIR only', () => {
  const env = graphifyEnv('/h', { ...SECRETS, PATH: '/opt/evil:/usr/bin', HOME: '/elsewhere', PYTHONPATH: '/x', VIRTUAL_ENV: '/v' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
  assert.equal(env.HOME, '/h');
  assert.equal(env.PATH, MINIMAL_PATH);
  assert.equal(env.LANG, 'en_US.UTF-8');
  assert.equal(graphifyEnv('/h', { LANG: 'x; rm -rf /' }).LANG, 'en_US.UTF-8', 'an unusual LANG is replaced');
});

test('detection: first executable candidate and its version; nothing found; version not verified', async () => {
  const dir = tempDir('aw-graphify-detect-');
  try {
    const log = join(dir, 'log.jsonl');
    const stub = makeStub(dir, { log });
    const notExecutable = join(dir, 'plain');
    writeFileSync(notExecutable, '#!/bin/sh\n');
    chmodSync(notExecutable, 0o644);
    mkdirSync(join(dir, 'a-directory'));
    const found = await detectGraphify({ home: dir, env: SECRETS, candidates: [join(dir, 'missing'), notExecutable, join(dir, 'a-directory'), stub] });
    assert.deepEqual(found, { installed: true, path: stub, version: '0.9.69' });
    const [call] = readLog(log);
    assert.deepEqual(call.args, ['--version']);
    assert.deepEqual(envKeys(call.env), ['HOME', 'LANG', 'PATH', 'TMPDIR'], 'no API key reaches the version check');
    assert.deepEqual(await detectGraphify({ home: dir, env: {}, candidates: [join(dir, 'missing')] }), { installed: false, path: null, version: null });
    const broken = makeStub(dir, { mode: 'noversion', log });
    assert.deepEqual(await detectGraphify({ home: dir, env: {}, candidates: [broken] }), { installed: true, path: broken, version: null });
    // Cached detection.
    let clock = 0;
    let calls = 0;
    const detect = createDetector(() => { calls += 1; return { home: dir, env: {}, candidates: [stub] }; }, { ttlMs: 1000, now: () => clock });
    await detect();
    await detect();
    assert.equal(calls, 1);
    clock = 2000;
    await detect();
    await detect(true);
    assert.equal(calls, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refresh runner: fixed arguments, project cwd, environment allowlist, no output kept', async () => {
  const dir = tempDir('aw-graphify-run-');
  try {
    const log = join(dir, 'log.jsonl');
    const root = join(dir, 'project');
    const graph = writeGraph(root, { nodes: [] });
    const before = statSync(graph).mtimeMs;
    const stub = makeStub(dir, { log, delayMs: 20 });
    const r = await runGraphifyUpdate({ bin: stub, root, home: join(dir, 'home'), env: { ...SECRETS, PATH: '/opt/evil' } });
    assert.equal(r.ok, true);
    assert.equal(r.code, 0);
    assert.equal(r.timedOut, false);
    assert.ok(Number.isInteger(r.durationMs) && r.durationMs >= 0);
    const [call] = readLog(log);
    assert.deepEqual(call.args, ['update', root]);
    assert.equal(call.cwd, root);
    assert.deepEqual(envKeys(call.env), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
    assert.equal(call.env.HOME, join(dir, 'home'));
    assert.equal(call.env.PATH, MINIMAL_PATH);
    assert.ok(!JSON.stringify(call.env).includes('secret'));
    assert.ok(statSync(graph).mtimeMs >= before);
    const failed = await runGraphifyUpdate({ bin: makeStub(dir, { mode: 'fail', log }), root, home: dir, env: {} });
    assert.deepEqual([failed.ok, failed.code, failed.timedOut], [false, 3, false]);
    const missing = await runGraphifyUpdate({ bin: join(dir, 'nope'), root, home: dir, env: {} });
    assert.equal(missing.ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refresh runner: bounded time, SIGTERM then SIGKILL to the process group', async () => {
  const dir = tempDir('aw-graphify-timeout-');
  try {
    const log = join(dir, 'log.jsonl');
    const root = join(dir, 'project');
    writeGraph(root, { nodes: [] });
    const polite = await runGraphifyUpdate({ bin: makeStub(dir, { mode: 'sleep', log }), root, home: dir, env: {}, timeoutMs: 300, killGraceMs: 10_000 });
    assert.equal(polite.ok, false);
    assert.equal(polite.timedOut, true);
    assert.equal(polite.signal, 'SIGTERM');
    assert.ok(polite.durationMs < 10_000, String(polite.durationMs)); // no SIGKILL needed
    // The first run of a new executable can be slow (macOS checks it), so the
    // stub is run once before it has to install its SIGTERM handler in time.
    const stubbornBin = makeStub(dir, { mode: 'stubborn', log });
    execFileSync(stubbornBin, ['--version']);
    const stubborn = await runGraphifyUpdate({ bin: stubbornBin, root, home: dir, env: {}, timeoutMs: 1500, killGraceMs: 300 });
    assert.equal(stubborn.timedOut, true);
    assert.equal(stubborn.signal, 'SIGKILL', 'a process ignoring SIGTERM is killed after the grace period');
    assert.ok(stubborn.durationMs >= 1750 && stubborn.durationMs < 20_000, String(stubborn.durationMs));
    for (const { pid } of readLog(log)) assert.equal(alive(pid), false, `process ${pid} stopped`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refresh runner: a server that exits stops its running refreshes', async () => {
  const dir = tempDir('aw-graphify-exit-');
  try {
    const log = join(dir, 'log.jsonl');
    const root = join(dir, 'project');
    writeGraph(root, { nodes: [] });
    const bin = makeStub(dir, { mode: 'sleep', log });
    execFileSync(bin, ['--version']);
    const module = new URL('../knowledge/graphify-cli.mjs', import.meta.url).href;
    // A separate "server" process starts a refresh and exits while it runs.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { runGraphifyUpdate } from ${JSON.stringify(module)};
      import { readFileSync } from 'node:fs';
      runGraphifyUpdate({ bin: ${JSON.stringify(bin)}, root: ${JSON.stringify(root)}, home: ${JSON.stringify(dir)}, env: {} });
      const started = () => readFileSync(${JSON.stringify(log)}, 'utf8').includes('"update"');
      const wait = () => (started() ? process.exit(0) : setTimeout(wait, 20));
      wait();
    `], { timeout: 20_000 });
    const update = readLog(log).find(c => c.args[0] === 'update');
    assert.ok(update, 'the refresh had started');
    const deadline = Date.now() + 15_000;
    while (alive(update.pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    assert.equal(alive(update.pid), false, 'the detached refresh was terminated with its server');
    assert.equal(activeRefreshes(), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('single flight per project', async () => {
  const refresher = createRefresher();
  let release;
  const gate = new Promise(r => { release = r; });
  const first = refresher.run('alpha', async () => { await gate; return 'done'; });
  assert.ok(first);
  assert.equal(refresher.busy('alpha'), true);
  assert.equal(refresher.run('alpha', async () => 'second'), null, 'a second run for the same project is refused');
  const other = refresher.run('beta', async () => 'beta');
  assert.equal(await other, 'beta', 'other projects are independent');
  release();
  assert.equal(await first, 'done');
  await new Promise(r => setImmediate(r));
  assert.equal(refresher.busy('alpha'), false);
  const failing = refresher.run('alpha', async () => { throw new Error('x'); });
  await assert.rejects(failing);
  await new Promise(r => setImmediate(r));
  assert.equal(refresher.busy('alpha'), false, 'a failed run releases the slot');
});
