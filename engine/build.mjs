// Bundles the engine into plugin/dist, so the plugin and the extension run with no npm install.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const out = path.join(here, '../plugin/dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const hash = createHash('sha256');
for (const f of fs.readdirSync(path.join(here, 'src')).sort()) hash.update(fs.readFileSync(path.join(here, 'src', f)));
fs.writeFileSync(path.join(out, 'BUILD'), hash.digest('hex').slice(0, 12));
await build({
    entryPoints: [path.join(here, 'src/cli.ts')], outfile: path.join(out, 'senior.mjs'),
    bundle: true, platform: 'node', format: 'esm', target: 'node20', minify: true, legalComments: 'none', logLevel: 'warning',
    banner: { js: "import{createRequire as __cr}from'node:module';import{fileURLToPath as __fu}from'node:url';import __pa from'node:path';const require=__cr(import.meta.url),__filename=__fu(import.meta.url),__dirname=__pa.dirname(__filename);" },
});
const from = (...p) => path.join(here, 'node_modules', ...p);
for (const f of fs.readdirSync(from('typescript/lib'))) if (/^lib\..*\.d\.ts$|^lib\.d\.ts$/.test(f)) fs.copyFileSync(from('typescript/lib', f), path.join(out, f));
fs.copyFileSync(from('web-tree-sitter/tree-sitter.wasm'), path.join(out, 'web-tree-sitter.wasm'));
for (const g of ['python', 'go', 'rust']) fs.copyFileSync(from(`tree-sitter-wasms/out/tree-sitter-${g}.wasm`), path.join(out, `tree-sitter-${g}.wasm`));
fs.writeFileSync(path.join(out, 'THIRD-PARTY.txt'), [
    'typescript (Apache-2.0)', fs.readFileSync(from('typescript/LICENSE.txt'), 'utf8'),
    'web-tree-sitter (MIT)', fs.readFileSync(from('web-tree-sitter/LICENSE'), 'utf8'),
    'tree-sitter-wasms (Unlicense) and the Python, Go and Rust tree-sitter grammars (MIT)',
].join('\n\n'));
