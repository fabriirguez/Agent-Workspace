// Build script committed into the temporary fixture repositories. It installs
// runtime dependencies into node_modules (ignored by git) the way npm ci
// would, including a transitive package and a subpath export, and writes the
// UI bundle into dist/.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const write = (path, text) => {
  mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  writeFileSync(path, text);
};

write('node_modules/fixture-dep/package.json', JSON.stringify({
  name: 'fixture-dep', version: '1.0.0', type: 'module',
  exports: { '.': './index.js', './extra': './extra.js' },
  dependencies: { 'fixture-sub': '1.0.0' }
}));
write('node_modules/fixture-dep/index.js', "import 'fixture-sub';\nexport default 1;\n");
write('node_modules/fixture-dep/extra.js', 'export const extra = 1;\n');
write('node_modules/fixture-sub/package.json', JSON.stringify({ name: 'fixture-sub', version: '1.0.0', type: 'module', exports: './index.js' }));
write('node_modules/fixture-sub/index.js', 'export default 2;\n');
write('dist/monitor.html', '<html>' + JSON.parse(readFileSync('package.json', 'utf8')).version + '</html>');
