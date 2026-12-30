import { describe, expect, it, vi } from 'vitest';
import { fixPrompt } from '../commands';
import type { View } from '../impact/controller';
import { buildDiagnostics } from '../impact/diagnostics';
import { label } from '../impact/lens';
import { Announcer, light } from '../impact/status';

const finding = (file: string, line: number, symbol = 'total') => ({
    id: `${file}${line}`, kind: 'break' as const, severity: 'high' as const, file, line, col: 5, endLine: line, endCol: 9, code: 'TS1', message: 'Expected 1',
    cause: { file: 'src/price.ts', line: 2, col: 17, symbol },
});
const view = (findings = [finding('src/a.ts', 3)], more = {}, check = {}): View => ({
    root: '/r', ai: [], busy: undefined,
    check: { status: findings.length ? 'broken' : 'clear', findings, changed: [], changedFiles: ['src/price.ts'], notReached: 0, notes: [], ms: 1, ...check }, ...more,
});

describe('status light', () => {
    it('never shows a pass when the check failed or was partial', () => {
        expect(light(view([], { check: undefined, error: 'boom' })).text).toContain('not checked');
        expect(light(view([], {}, { status: 'unchecked', notReached: 4 })).text).toContain('partly checked');
        expect(light(view([])).text).toBe('$(check) Senior');
    });
    it('counts what is broken', () => expect(light(view())).toMatchObject({ text: '$(error) 1 broken', colour: 'error' }));
});

describe('squiggles', () => {
    it('marks the broken place and the edit that caused it', () => {
        const d = buildDiagnostics(view(), () => false);
        expect([...d.keys()].sort()).toEqual(['/r/src/a.ts', '/r/src/price.ts']);
        expect(d.get('/r/src/price.ts')![0].message).toBe('Your change to total breaks 1 place in 1 file.');
        expect(d.get('/r/src/price.ts')![0].relatedInformation).toHaveLength(1);
    });
    it('does not repeat what the editor already shows in an open file', () => {
        expect([...buildDiagnostics(view(), f => f === '/r/src/a.ts').keys()]).toEqual(['/r/src/price.ts']);
    });
});

describe('pop-ups', () => {
    it('announces a change once, and again only after it was fixed', () => {
        const a = new Announcer();
        expect(a.next(view([finding('src/a.ts', 3), finding('src/b.ts', 1)]))!.text).toBe('Your change to total breaks 2 places in 2 other files.');
        expect(a.next(view())).toBeUndefined();
        expect(a.next(view([], { check: undefined, error: 'x' }))).toBeUndefined();
        expect(a.next(view())).toBeUndefined();
        a.next(view([]));
        expect(a.next(view())).toBeDefined();
    });
    it('stays quiet about breaks inside the file being edited', () => {
        expect(new Announcer().next(view([finding('src/price.ts', 9)]))).toBeUndefined();
    });
});

it('caller labels read naturally', () => {
    expect(label({ name: 'x', line: 1, callers: 1, tests: 0, files: 1 })).toBe('1 use in 1 file, no tests');
    expect(label({ name: 'x', line: 1, callers: 0, tests: 2, files: 0 })).toBe('used only in tests (2)');
});

it('the fix request names each place and protects the change', () => {
    const p = fixPrompt([finding('src/a.ts', 3)]);
    expect(p).toContain('src/a.ts:3 Expected 1');
    expect(p).toContain('Do not undo my change');
    vi.restoreAllMocks();
});
