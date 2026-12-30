// Runs the built extension inside a real editor, in a throwaway profile, on a throwaway repo.
// Usage: npm run test:editor [path to the Cursor or VS Code program]
import { runTests } from '@vscode/test-electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sen-')));
const repo = path.join(temp, 'repo');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
const write = (f, t) => fs.writeFileSync(path.join(repo, f), t);
write('tsconfig.json', '{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","noEmit":true},"include":["src"]}');
write('src/price.ts', 'export function total(net: number, taxRate: number): number {\n    return net * (1 + taxRate);\n}\n');
write('src/checkout.ts', `import { total } from './price';\nexport const due = total(10, 0.2);\n`);
const results = path.join(temp, 'results.txt');
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: repo });
git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'start');
try {
    await runTests({
        vscodeExecutablePath: process.argv[2], extensionDevelopmentPath: path.join(here, '..'), extensionTestsPath: path.join(here, 'suite.cjs'),
        extensionTestsEnv: { SENIOR_HOME: path.join(temp, 'h'), ELECTRON_RUN_AS_NODE: undefined, SENIOR_RESULTS: results },
        launchArgs: [repo, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--user-data-dir', path.join(temp, 'u'), '--extensions-dir', path.join(temp, 'e')],
    });
    console.log(fs.readFileSync(results, 'utf8'));
} finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
