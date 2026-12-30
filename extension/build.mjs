import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const engine = path.join(here, '../plugin/dist');
if (!fs.existsSync(path.join(engine, 'BUILD'))) throw new Error('build the engine first: npm run build in ../engine');
fs.rmSync(path.join(here, 'out'), { recursive: true, force: true });
await build({
    entryPoints: [path.join(here, 'src/extension.ts')], outfile: path.join(here, 'out/extension.js'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], minify: true, logLevel: 'warning',
    define: { 'import.meta.url': '"file:///unused"' },
});
fs.cpSync(engine, path.join(here, 'out/engine'), { recursive: true });
fs.copyFileSync(path.join(here, 'src/ui/panel.html'), path.join(here, 'out/panel.html'));
