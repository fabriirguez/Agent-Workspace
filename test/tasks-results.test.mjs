// Provider output normalization: bounds, invalid output, redaction and
// evidence verification inside the project root.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS, TaskResult } from '../shared/tasks-contract.mjs';
import { normalizeLines, normalizeResult, redactor, relativeEvidencePath, RESULT_JSON_SCHEMA, verifyEvidence } from '../tasks/results.mjs';

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aw-evidence-')));
  const root = join(dir, 'root');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'SECRET CONTENT a\n');
  writeFileSync(join(dir, 'outside.txt'), 'SECRET CONTENT outside\n');
  symlinkSync(join(dir, 'outside.txt'), join(root, 'src', 'escape.js'));
  symlinkSync(join(root, 'src', 'a.js'), join(root, 'src', 'inner-link.js'));
  return { dir, root, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const finding = evidence => ({ title: 'T', detail: 'D', severity: 'low', evidence });

test('the result schema is strict and matches the contract fields', () => {
  assert.equal(RESULT_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(RESULT_JSON_SCHEMA.required, ['status', 'summary', 'findings']);
  const item = RESULT_JSON_SCHEMA.properties.findings.items;
  assert.deepEqual(item.required, ['title', 'detail', 'severity', 'evidence']);
  assert.deepEqual(item.properties.evidence.items.required, ['file', 'lines']);
});

test('output without the result shape is invalid', () => {
  for (const raw of [null, 'text', 42, [], {}, { summary: 3 }, { summary: 'x', findings: 'many' }]) {
    assert.equal(normalizeResult(raw).ok, false, JSON.stringify(raw));
  }
  const ok = normalizeResult({ summary: 'only a summary' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.result, { status: 'partial', summary: 'only a summary', findings: [], truncated: false });
});

test('texts and lists are bounded, control characters removed, unknown fields dropped', () => {
  const raw = {
    status: 'succeeded',
    summary: 'S'.repeat(LIMITS.summaryMax + 100) + '\u0007',
    extra: 'DROPPED',
    findings: Array.from({ length: LIMITS.findingsMax + 5 }, (_, i) => ({
      title: `Line\none ${i}\u0000`,
      detail: 'D'.repeat(LIMITS.findingDetailMax + 1),
      severity: i === 0 ? 'catastrophic' : 'high',
      evidence: Array.from({ length: LIMITS.evidenceMax + 3 }, () => ({ file: 'src/a.js', lines: '12-30', extra: 1 })),
      extra: 'DROPPED'
    }))
  };
  const r = normalizeResult(raw);
  assert.equal(r.ok, true);
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.summary.length, LIMITS.summaryMax);
  assert.equal(r.result.findings.length, LIMITS.findingsMax);
  const f = r.result.findings[0];
  assert.equal(f.title, 'Line one 0');
  assert.equal(f.detail.length, LIMITS.findingDetailMax);
  assert.equal(f.severity, 'info', 'unknown severities become info');
  assert.equal(f.evidence.length, LIMITS.evidenceMax);
  assert.deepEqual(f.evidence[0], { file: 'src/a.js', lines: 'L12-L30' });
  assert(!JSON.stringify(r).includes('DROPPED'));
});

test('line references are normalized', () => {
  assert.equal(normalizeLines('L10-L20'), 'L10-L20');
  assert.equal(normalizeLines('L10-20'), 'L10-20');
  assert.equal(normalizeLines('10-20'), 'L10-L20');
  assert.equal(normalizeLines('lines 7'), 'L7');
  assert.equal(normalizeLines(5), 'L5');
  assert.equal(normalizeLines('around the top'), null);
  assert.equal(normalizeLines(null), null);
});

test('evidence paths are relative to the root; escapes are dropped', () => {
  const roots = ['/p/root', '/alt/root'];
  assert.equal(relativeEvidencePath('src/a.js', roots), 'src/a.js');
  assert.equal(relativeEvidencePath('./src/a.js', roots), 'src/a.js');
  assert.equal(relativeEvidencePath('src/../src/a.js', roots), 'src/a.js');
  assert.equal(relativeEvidencePath('/p/root/src/a.js', roots), 'src/a.js', 'absolute paths inside the root become relative');
  assert.equal(relativeEvidencePath('/alt/root/b.md', roots), 'b.md');
  assert.equal(relativeEvidencePath('/etc/passwd', roots), null);
  assert.equal(relativeEvidencePath('/p/rootother/x', roots), null);
  assert.equal(relativeEvidencePath('../outside.txt', roots), null);
  assert.equal(relativeEvidencePath('src/../../outside.txt', roots), null);
  assert.equal(relativeEvidencePath('..', roots), null);
  assert.equal(relativeEvidencePath('.', roots), null);
  assert.equal(relativeEvidencePath('a\u0000b', roots), null);
  assert.equal(relativeEvidencePath(7, roots), null);
});

test('evidence is verified inside the root without reading files; links that escape are not verified', async () => {
  const p = project();
  try {
    const r = normalizeResult({
      status: 'succeeded', summary: 'ok',
      findings: [finding([
        { file: 'src/a.js', lines: 'L1' },
        { file: `${p.root}/src/a.js`, lines: null },
        { file: 'src/a.js:3-4', lines: null },
        { file: 'src/missing.js', lines: null },
        { file: 'src', lines: null },
        { file: 'src/escape.js', lines: null },
        { file: 'src/inner-link.js', lines: null },
        { file: '../outside.txt', lines: null },
        { file: join(p.dir, 'outside.txt'), lines: null }
      ])]
    });
    const v = await verifyEvidence(r.result, { root: p.root, roots: [p.root] });
    assert.ok(TaskResult.safeParse(v).success);
    assert.deepEqual(v.findings[0].evidence, [
      { file: 'src/a.js', lines: 'L1', verified: true },
      { file: 'src/a.js', lines: null, verified: true },
      { file: 'src/a.js', lines: 'L3-L4', verified: true },
      { file: 'src/missing.js', lines: null, verified: false },
      { file: 'src', lines: null, verified: false },
      { file: 'src/escape.js', lines: null, verified: false },
      { file: 'src/inner-link.js', lines: null, verified: true }
    ]);
    assert.equal(v.truncated, true, 'dropped evidence is reported');
    const text = JSON.stringify(v);
    assert(!text.includes('SECRET'), 'no file content is returned');
    assert(!text.includes(p.dir), 'no absolute path is returned');
  } finally { p.cleanup(); }
});

test('free text is redacted: roots, home, temporary folders and secrets', () => {
  const redact = redactor({ roots: ['/Users/x/Projects/app'], home: '/Users/x', secrets: ['11111111-2222-4333-8444-555555555555'] });
  assert.equal(redact('See /Users/x/Projects/app/src/a.js now'), 'See src/a.js now');
  assert.equal(redact('Root is /Users/x/Projects/app.'), 'Root is [project root].');
  assert.equal(redact('Sibling /Users/x/Projects/app-two/x'), 'Sibling ~/Projects/app-two/x');
  assert.equal(redact('Config in /Users/x/.zshrc'), 'Config in ~/.zshrc');
  assert.equal(redact('Other /Users/someone/file'), 'Other ~/file');
  assert.equal(redact('Temp /var/folders/ab/cd/T/aw-x/file.txt'), 'Temp [temp]');
  assert.equal(redact('session 11111111-2222-4333-8444-555555555555'), 'session [redacted]');
  const r = normalizeResult({ summary: 'At /Users/x/Projects/app/src/a.js', findings: [{ title: 'In /Users/x/secret', detail: '/Users/x/Projects/app/b', severity: 'low', evidence: [] }] }, { redact });
  assert(!JSON.stringify(r).includes('/Users/'));
});
