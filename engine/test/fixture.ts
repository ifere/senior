import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const dist = path.join(import.meta.dirname, '../../plugin/dist/senior.mjs');
process.env.SENIOR_ASSETS = path.dirname(dist);

const FILES: Record<string, string> = {
    'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","moduleResolution":"bundler","target":"es2022","noEmit":true},"include":["src"]}',
    'src/price.ts': `export interface Item { price: number; qty: number }
export function total(items: Item[], taxRate: number): number {
    return items.reduce((s, i) => s + i.price * i.qty, 0) * (1 + taxRate);
}
`,
    'src/index.ts': `export * from './price';\n`,
    'src/checkout.ts': `import { total as sum, type Item } from './index';
export const checkout = (items: Item[]) => ({ due: sum(items, 0.2) });
`,
    // Never names Item or price.ts: only reachable through what checkout returns.
    'src/page.ts': `import { checkout } from './checkout';
export const label = () => checkout([]).due.toFixed(2);
`,
    'src/old.ts': `import { nothing } from './price';\nexport const x: number = 'already wrong';\n`,
    'test/price.test.ts': `import { total } from '../src/price';\nif (total([{ price: 1, qty: 2 }], 0) !== 2) throw new Error('bad');\n`,
    'web/a.js': `export function hi() { return 1; }\n`,
    'web/b.js': `import { hi } from './a.js';\nhi();\n`,
    'api/hello.py': `def greet(name):\n    return "hi " + name\n\ndef keep():\n    return 1\n`,
    'api/app.py': `from hello import greet, keep\n\ndef main():\n    print(greet("x"), keep())\n`,
    'api/a.go': `package main\n\nfunc Add(a int, b int) int { return a + b }\n`,
    'api/b.go': `package main\n\nfunc main() { println(Add(1, 2)) }\n`,
    'api/lib.rs': `fn add(a: i32) -> i32 { a }\nfn run() { add(1); }\n`,
};

export function repo() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'senior-')));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'snr-'));
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'pipe' }).toString();
    const write = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
    for (const [f, t] of Object.entries(FILES)) write(f, t);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'start');
    const edit = (f: string, from: string, to: string) => {
        const text = fs.readFileSync(path.join(root, f), 'utf8');
        if (!text.includes(from)) throw new Error(`${from} is not in ${f}`);
        write(f, text.replace(from, to));
    };
    const run = (args: string[], input?: object) => {
        try {
            return { code: 0, out: execFileSync('node', [dist, ...args], { cwd: root, env: { ...process.env, SENIOR_HOME: home }, input: input ? JSON.stringify(input) : '', stdio: 'pipe' }).toString() };
        } catch (e) {
            const x = e as { status: number; stdout: Buffer; stderr: Buffer };
            return { code: x.status, out: x.stdout.toString() + x.stderr.toString() };
        }
    };
    const reset = () => { git('checkout', '-q', '.'); git('clean', '-qfd'); };
    const remove = () => { run(['stop']); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); };
    return { root, home, git, write, edit, run, reset, remove };
}
