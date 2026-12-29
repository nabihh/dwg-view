import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile, copyFile } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await cp('public', 'dist', { recursive: true });
await copyFile('node_modules/@mlightcad/libredwg-web/wasm/libredwg-web.wasm', 'dist/libredwg-web.wasm');
await copyFile('LICENSE', 'dist/LICENSE.txt');

await esbuild.build({
  entryPoints: ['src/app.js', 'src/worker.js'],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  target: ['safari16'],
  minify: true,
  external: ['module', 'node:*'], // only used by the WASM glue under Node
  legalComments: 'linked',
  logLevel: 'warning',
});

const files = (await readdir('dist')).filter((f) => !f.endsWith('.LEGAL.txt')).sort();
const hash = createHash('sha256');
for (const f of files) hash.update(f).update(await readFile(`dist/${f}`));
const version = hash.digest('hex').slice(0, 12);
const sw = await readFile('src/sw.js', 'utf8');
await writeFile('dist/sw.js', `const VERSION = '${version}';\nconst FILES = ${JSON.stringify(['./', ...files])};\n${sw}`);
await writeFile('dist/.nojekyll', '');
console.log(`built dist/ (${files.length} files, version ${version})`);
