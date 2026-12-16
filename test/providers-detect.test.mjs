// Truthful provider states for Claude Code, Codex, TRAE and ChatGPT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Provider } from '../shared/integrations-contract.mjs';
import { createDetector, createProviders, recordVerifiedRun } from '../providers/index.mjs';
import { makeWorkspace, writeStub } from './fixtures/tasks/workspace.mjs';

const PLIST = '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key>\n\t<string>3.6.24</string></dict></plist>';

function setup(ws, { claude = true, codex = true, trae = true, loginExit = 0 } = {}) {
  const options = {
    'claude-code': { binary: claude ? writeStub(ws.dir, 'claude', { version: '2.1.346 (Claude Code)' }).file : join(ws.dir, 'none') },
    codex: { binary: codex ? writeStub(ws.dir, 'codex', { version: 'codex-cli 0.174.0', loginExit }).file : join(ws.dir, 'none') },
    trae: { app: join(ws.dir, 'Trae.app') }
  };
  if (trae) {
    mkdirSync(join(ws.dir, 'Trae.app', 'Contents'), { recursive: true });
    writeFileSync(join(ws.dir, 'Trae.app', 'Contents', 'Info.plist'), PLIST);
  }
  const adapters = createProviders({ home: ws.home, options });
  return createDetector({ adapters, registry: ws.registry, dataDir: ws.dataDir });
}

const byId = list => Object.fromEntries(list.map(p => [p.id, p]));

test('installed CLIs are available; nothing is connected without evidence', async () => {
  const ws = makeWorkspace({ projects: [
    { id: 'alpha' },
    { id: 'beta', providers: { codex: { enabled: true, dataSharing: true } } },
    { id: 'gamma', providers: { codex: { enabled: true, dataSharing: false } } }
  ] });
  try {
    const detector = setup(ws, { loginExit: 1 });
    const states = await detector.states();
    for (const p of states) assert.ok(Provider.safeParse(p).success, p.id);
    assert.deepEqual(states.map(p => p.id), ['claude-code', 'codex', 'trae', 'chatgpt']);
    const s = byId(states);
    assert.deepEqual([s['claude-code'].state, s['claude-code'].reason, s['claude-code'].version], ['available', 'cli-found', '2.1.346']);
    assert.equal(s['claude-code'].projectsEnabled, 3);
    assert.deepEqual([s.codex.state, s.codex.reason, s.codex.version], ['requires-authorization', 'not-logged-in', '0.174.0']);
    assert.equal(s.codex.projectsEnabled, 1, 'data sharing is required');
    assert.deepEqual([s.trae.state, s.trae.reason, s.trae.version], ['limited', 'observe-handoff', '3.6.24']);
    assert.deepEqual(s.trae.capabilities, ['observe', 'handoff']);
    assert.deepEqual([s.chatgpt.state, s.chatgpt.reason, s.chatgpt.version], ['limited', 'handoff-only', null]);
    assert.deepEqual(s.chatgpt.capabilities, ['handoff']);
    assert.equal(s.chatgpt.projectsEnabled, 0);
    assert(!JSON.stringify(states).includes('SECRET-TOKEN-VALUE'), 'login status output is never read into the result');
    assert(!JSON.stringify(states).includes(ws.dir));
  } finally { ws.cleanup(); }
});

test('Claude Code is connected only after a recorded successful run; Codex after a reported login', async () => {
  const ws = makeWorkspace();
  try {
    const detector = setup(ws, { loginExit: 0 });
    assert.equal(byId(await detector.states())['claude-code'].state, 'available');
    recordVerifiedRun(ws.dataDir, 'claude-code', '2026-12-13T10:00:00.000Z');
    assert.equal(byId(await detector.states())['claude-code'].state, 'available', 'nothing is recorded without the runtime directory');
    mkdirSync(join(ws.dataDir, 'runtime'), { recursive: true });
    recordVerifiedRun(ws.dataDir, 'claude-code', '2026-12-13T10:00:00.000Z');
    const s = byId(await detector.states());
    assert.deepEqual([s['claude-code'].state, s['claude-code'].reason], ['connected', 'verified-run']);
    assert.deepEqual([s.codex.state, s.codex.reason], ['connected', 'logged-in']);
  } finally { ws.cleanup(); }
});

test('missing software is unavailable; results are cached until a refresh', async () => {
  const ws = makeWorkspace();
  try {
    const detector = setup(ws, { claude: false, codex: false, trae: false });
    const s = byId(await detector.states());
    for (const id of ['claude-code', 'codex', 'trae']) {
      assert.deepEqual([s[id].state, s[id].reason, s[id].version, s[id].capabilities], ['unavailable', 'not-installed', null, []], id);
    }
    assert.equal(s.chatgpt.state, 'limited');
    // Installing later is seen only after a refresh.
    const stub = writeStub(ws.dir, 'late-claude', { version: '2.2.0' });
    const adapters = createProviders({ home: ws.home, options: { 'claude-code': { binary: stub.file }, codex: { binary: join(ws.dir, 'none') }, trae: { app: join(ws.dir, 'none') } } });
    const fresh = createDetector({ adapters, registry: ws.registry, dataDir: ws.dataDir });
    const first = byId(await fresh.states());
    assert.equal(first['claude-code'].version, '2.2.0');
    assert.equal(stub.calls().length, 1);
    await fresh.states();
    assert.equal(stub.calls().length, 1, 'cached');
    await fresh.states({ refresh: true });
    assert.equal(stub.calls().length, 2, 'refreshed');
  } finally { ws.cleanup(); }
});
