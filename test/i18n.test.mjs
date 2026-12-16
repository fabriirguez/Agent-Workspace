import test from 'node:test';
import assert from 'node:assert/strict';
import { leaves, locale, strings, t } from '../i18n/en.mjs';

test('dictionary is frozen, English and complete', () => {
  assert.equal(locale, 'en');
  assert(Object.isFrozen(strings));
  const all = leaves();
  assert(all.length > 60);
  for (const [key, value] of all) {
    assert.equal(typeof value, 'string', key);
    assert(value.trim().length > 0, `empty: ${key}`);
    assert(!/[áéíóúñ¿¡]/i.test(value), `non-English characters in ${key}: ${value}`);
  }
  const keys = all.map(([k]) => k);
  assert.equal(new Set(keys).size, keys.length);
});

test('t() resolves keys and interpolates placeholders', () => {
  assert.equal(t('controls.refresh'), 'Refresh');
  assert.equal(t('sessions.label', { n: 3 }), 'Open session 3');
  assert.equal(t('app.versionMismatch', { ui: '1', server: '2' }), 'UI v1 and server v2 differ. Rebuild the UI bundle.');
  assert.equal(t('status.lastQuery', {}), 'Last query: {time}', 'unknown placeholders are left intact');
  assert.throws(() => t('nope.missing'), /Missing translation/);
  assert.throws(() => t('controls'), /not a string/);
});

test('F15: every machine-readable session state and kind has a display label', async () => {
  const { SESSION_KINDS, SESSION_STATES } = await import('../shared/contract.mjs');
  for (const s of SESSION_STATES) assert.equal(typeof strings.sessionState[s], 'string', `state ${s}`);
  for (const k of SESSION_KINDS) assert.equal(typeof strings.kind[k], 'string', `kind ${k}`);
  assert.deepEqual(Object.keys(strings.sessionState).sort(), [...SESSION_STATES].sort(), 'no orphan labels');
});

test('F15: no Spanish words survive, including ASCII-only ones', () => {
  const spanish = /\b(el|los|las|del|que|para|sin|una|unos|proyecto|proyectos|sesion|sesiones|actualizar|consulta|consultando|pendiente|conectado|conectando|datos|informe|informes|ninguna|ninguno|desconocido|vista|vistas|error al|no se)\b/i;
  for (const [key, value] of leaves()) assert.doesNotMatch(value, spanish, `${key}: ${value}`);
});

test('S2-12: the declared Node minimum satisfies every direct dependency', async () => {
  const { readFile } = await import('node:fs/promises');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const [, ours] = /^>=(\d+\.\d+\.\d+) <23$/.exec(pkg.engines.node) ?? [];
  assert.ok(ours, 'engines has the form >=22.x.y <23');
  const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
  const full = v => [...v.split('.'), '0', '0'].slice(0, 3).join('.');
  // Lowest Node 22 version a range accepts (null when it accepts no 22.x).
  const min22 = range => {
    let best = null;
    for (const alt of range.split('||').map(s => s.trim())) {
      let m;
      if ((m = /^\^(22(?:\.\d+){0,2})$/.exec(alt))) best = best && cmp(best, full(m[1])) < 0 ? best : full(m[1]);
      else if ((m = /^>=\s*(\d+(?:\.\d+){0,2})/.exec(alt)) && Number(m[1].split('.')[0]) <= 22) {
        const v = Number(m[1].split('.')[0]) < 22 ? '22.0.0' : full(m[1]);
        best = best && cmp(best, v) < 0 ? best : v;
      }
    }
    return best;
  };
  for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
    const dep = JSON.parse(await readFile(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8'));
    const range = dep.engines?.node;
    if (!range) continue;
    const needed = min22(range);
    assert.ok(needed, `${name} (${range}) accepts Node 22`);
    assert.ok(cmp(ours, needed) >= 0, `${name} needs Node ${needed}, engines allows ${ours}`);
  }
});
