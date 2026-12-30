import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, expect, test } from 'vitest';
import { Engine, Superseded } from '../src/check.js';
import { repo } from './fixture.js';

const r = repo();
const engine = new Engine(r.root);
afterEach(() => r.reset());
afterAll(() => r.remove());
const places = (x: { findings: { file: string; line: number }[] }) => x.findings.map(f => `${f.file}:${f.line}`).sort();

test('a clean repo reports nothing, including errors that were already there', async () => {
    expect((await engine.check()).status).toBe('nothing-changed');
    r.edit('src/old.ts', 'export const x', '// moved down\nexport const x');
    const x = await engine.check();
    expect(x.status).toBe('clear');
    expect(x.findings).toEqual([]);
});

test('finds callers through a re-export and a renamed import, and tests outside the tsconfig', async () => {
    r.edit('src/price.ts', 'taxRate: number)', 'opts: { taxRate: number })');
    r.edit('src/price.ts', '1 + taxRate', '1 + opts.taxRate');
    for (const quick of [true, false]) {
        const x = await engine.check({ quick });
        expect(places(x)).toEqual(['src/checkout.ts:2', 'test/price.test.ts:2']);
        expect(x.findings[0].cause).toMatchObject({ symbol: 'total', file: 'src/price.ts', line: 2 });
    }
    const [total] = (await engine.check()).changed;
    expect(total).toMatchObject({ name: 'total' });
    expect(total.callers.map(c => [c.file, c.test])).toEqual(expect.arrayContaining([['src/checkout.ts', false], ['test/price.test.ts', true]]));
});

test('follows a changed type into a file that never names it', async () => {
    r.edit('src/price.ts', '): number {', '): string {');
    r.edit('src/price.ts', 'return items', 'return "" + items');
    expect(places(await engine.check())).toContain('src/page.ts:2');
});

test('a change inside a function breaks nothing but still lists who uses it', async () => {
    r.edit('src/price.ts', 'return items', 'console.log(1); return items');
    const x = await engine.check();
    expect(x.status).toBe('clear');
    expect(x.changed.map(c => c.name)).toEqual(['total']);
    expect(x.changed[0].before).toBeUndefined();
});

test('deleting a file breaks what imported it', async () => {
    fs.rmSync(path.join(r.root, 'src/checkout.ts'));
    expect(places(await engine.check())).toEqual(['src/page.ts:1']);
});

test('a new file is checked, and fixing the problem clears it', async () => {
    r.write('src/new.ts', 'export const n: number = "x";\n');
    expect(places(await engine.check())).toEqual(['src/new.ts:1']);
    r.write('src/new.ts', 'export const n: number = 1;\n');
    expect((await engine.check()).status).toBe('clear');
});

test('the comparison point moves when a commit is made', async () => {
    r.write('src/new.ts', 'export const n: number = "x";\n');
    r.git('add', '-A'); r.git('commit', '-qm', 'bad');
    expect((await engine.check()).status).toBe('nothing-changed');
    expect(places(await engine.check({ base: 'HEAD~1' }))).toEqual(['src/new.ts:1']);
    r.git('reset', '-q', '--hard', 'HEAD~1');
    r.edit('src/price.ts', 'function total', 'function totals');
    expect((await engine.check()).findings.length).toBeGreaterThan(0);
});

test('plain JavaScript: a removed export is caught, untyped code is left alone', async () => {
    r.edit('web/a.js', 'export function hi()', 'export function hello(a)');
    r.write('web/c.js', 'const o = {}; o.anything = 1; document.x.y();\n');
    expect(places(await engine.check())).toEqual(['web/b.js:1']);
});

test('Python: a removed import is broken; the result admits types were not checked', async () => {
    r.edit('api/hello.py', 'def greet', 'def hello');
    const x = await engine.check();
    expect(places(x)).toEqual(['api/app.py:1']);
    expect(x.notes.join()).toMatch(/types are not checked/);
    r.reset();
    r.edit('api/hello.py', 'return 1', 'return 2');
    expect((await engine.check()).status).toBe('unchecked');
});

test('Go and Rust: lists callers by name', async () => {
    r.edit('api/a.go', 'b int)', 'b int, c int)');
    r.edit('api/lib.rs', 'a: i32)', 'a: i32, b: i32)');
    const x = await engine.check();
    expect(x.changed.map(c => [c.name, c.callers.map(u => u.file)])).toEqual(expect.arrayContaining([['Add', ['api/b.go']], ['add', ['api/lib.rs']]]));
});

test('an older check gives way to a newer one', async () => {
    r.edit('src/price.ts', 'total', 'totals');
    await expect(engine.check({ cancelled: () => true })).rejects.toBeInstanceOf(Superseded);
});

test('running out of time is reported, not hidden', async () => {
    r.edit('src/price.ts', 'price: number;', 'price: number; note?: string;');
    const x = await engine.check({ budgetMs: -1 });
    expect(x.notReached).toBeGreaterThan(0);
    expect(x.status).toBe('unchecked');
});

test('callers, two steps out', async () => {
    const [t] = await engine.callers('total', undefined, 2);
    expect(t.callers.map(c => [c.file, c.depth])).toEqual(expect.arrayContaining([['src/checkout.ts', 1], ['src/page.ts', 2]]));
    expect((await engine.outline('src/price.ts')).find(o => o.name === 'total')).toMatchObject({ callers: 1, tests: 1, files: 1 });
});

test('an error that was already there stays old, even if its wording changes', async () => {
    r.write('src/shape.ts', 'export interface Shape { a: string; b: number }\n');
    r.write('src/uses.ts', `import type { Shape } from './shape';\nexport const s: Shape = 5;\n`);
    r.git('add', '-A'); r.git('commit', '-qm', 'already broken');
    r.edit('src/shape.ts', 'interface Shape {', 'interface Shape { c?: number;');
    expect((await engine.check()).findings).toEqual([]);
    r.edit('src/shape.ts', 'interface Shape', 'interface Form');
    expect(places(await engine.check())).toEqual(['src/uses.ts:1']);
    r.reset(); r.git('reset', '-q', '--hard', 'HEAD~1');
});
