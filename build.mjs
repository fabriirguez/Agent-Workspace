// Bundles the MCP Apps UI into a single self-contained HTML document.
// Output: dist/monitor.html (served by server.mjs as the ui:// resource).
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { t } from './i18n/en.mjs';

const MARKER = '<!--APP_SCRIPT-->';

/**
 * Builds the view. `root` is a file: URL of the project directory. File URLs
 * are always converted with fileURLToPath so paths containing spaces or
 * non-ASCII characters work (URL.pathname keeps percent-encoding).
 */
/**
 * v0.9 bundle size: zod re-exports all of its ~120 message locales
 * ("export * as locales") from its classic and core entry points, which pulls
 * every locale into the bundle although only English is used (zod configures
 * it separately). Inside zod, that barrel is replaced by an empty module.
 */
const zodLocalesStub = {
  name: 'zod-locales-stub',
  setup(b) {
    b.onResolve({ filter: /\/locales\/index\.js$/ }, args =>
      /[\\/]zod[\\/]/.test(args.importer) ? { path: 'zod-locales', namespace: 'zod-locales-stub' } : undefined);
    b.onLoad({ filter: /.*/, namespace: 'zod-locales-stub' }, () => ({ contents: 'export {};', loader: 'js' }));
  }
};

export async function buildUi({ root = new URL('./', import.meta.url), outFile = new URL('dist/monitor.html', root) } = {}) {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const template = await readFile(new URL('ui/monitor.html', root), 'utf8');
  if (!template.includes(MARKER)) throw new Error(`ui/monitor.html must contain ${MARKER}`);

  const result = await build({
    entryPoints: [fileURLToPath(new URL('ui/main.mjs', root))],
    absWorkingDir: fileURLToPath(root),
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
    // The third-party license texts are not inlined; this banner points to them.
    banner: { js: '/*! Agent Workspace panel. Includes third-party code under the MIT and Apache-2.0 licenses; see THIRD_PARTY_NOTICES.md in the source repository. */' },
    charset: 'utf8',
    // F04: the SDK transport logs every protocol message with console.debug.
    // Production bundles drop all console calls and debugger statements.
    drop: ['console', 'debugger'],
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    plugins: [zodLocalesStub]
  });
  // A literal "</script>" inside the bundle would terminate the inline script.
  const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = template
    .replace(MARKER, () => `<script>${js}</script>`)
    .replaceAll('{{APP_VERSION}}', pkg.version);

  await mkdir(dirname(fileURLToPath(outFile)), { recursive: true });
  await writeFile(outFile, html);
  return { bytes: Buffer.byteLength(html), version: pkg.version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { bytes, version } = await buildUi();
  console.log(t('build.done', { size: (bytes / 1024).toFixed(0), version }));
}
