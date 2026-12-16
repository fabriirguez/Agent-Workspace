// Exports an SVG to PNG exactly as a browser renders it, with the font the
// design specifies, for places that cannot show the SVG (GitHub Mobile does
// not honour <picture> or prefers-color-scheme in READMEs).
//
//   node docs/assets/tools/svg-to-png.mjs <in.svg> <out.png> <scale> <font.woff2>
//
// The SVG is inlined in a throwaway HTML page that provides the font through
// @font-face (the branding SVGs ask for Inter, which is usually not installed),
// and Google Chrome, already installed, takes a headless screenshot at
// <scale> x the SVG's own size, with a transparent background. Chrome runs with
// a temporary profile, no component downloads and no network features; the
// profile and the page are deleted afterwards. Nothing is installed.
//
// Inter is distributed under the SIL Open Font License; fetch the variable
// woff2 from Google Fonts or rsms/inter for the render only. It is not
// committed: the PNG carries the rendered text.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [svgFile, outFile, scaleArg, fontFile] = process.argv.slice(2);
if (!svgFile || !outFile || !scaleArg || !fontFile) {
  console.error('usage: node svg-to-png.mjs <in.svg> <out.png> <scale> <font.woff2>');
  process.exit(2);
}
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const svg = readFileSync(svgFile, 'utf8');
const width = Number(/\bwidth="(\d+)"/.exec(svg)[1]);
const height = Number(/\bheight="(\d+)"/.exec(svg)[1]);
const font = readFileSync(fontFile).toString('base64');

const work = mkdtempSync(join(tmpdir(), 'svg-to-png-'));
try {
  const page = join(work, 'page.html');
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font}) format('woff2');font-weight:100 900;font-display:block}
html,body{margin:0;padding:0;background:transparent;width:${width}px;height:${height}px;overflow:hidden}
svg{display:block}
</style></head><body>${svg}</body></html>`);
  execFileSync(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-component-update', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,OnDeviceModel',
    `--user-data-dir=${join(work, 'profile')}`, `--force-device-scale-factor=${scaleArg}`,
    `--window-size=${width},${height}`, '--default-background-color=00000000', '--virtual-time-budget=4000',
    `--screenshot=${resolve(outFile)}`, `file://${page}`
  ], { stdio: 'ignore' });
  console.log(`${outFile}: ${Math.round(width * Number(scaleArg))} x ${Math.round(height * Number(scaleArg))}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
