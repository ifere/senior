import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { buildContext } from '../src/review.js';
import { Engine } from '../src/check.js';
import { review } from '../src/review.js';
import { repo } from './fixture.js';

const r = repo();
beforeEach(() => r.reset());
afterAll(() => r.remove());
const event = (session: string, extra = {}) => ({ session_id: session, cwd: r.root, tool_input: { file_path: path.join(r.root, 'src/price.ts') }, ...extra });
const breakIt = () => r.edit('src/price.ts', 'taxRate: number)', 'taxRate: string)');

test('check: exit codes and wording', () => {
    expect(r.run(['check'])).toMatchObject({ code: 0, out: 'No code changes to check.\n' });
    breakIt();
    const x = r.run(['check']);
    expect(x.code).toBe(1);
    expect(x.out).toContain('src/checkout.ts:2');
    expect(r.run(['check', '--base', 'no-such-branch']).code).toBe(2);
});

test('the background process is private to this user', () => {
    r.run(['check']);
    const socket = fs.readdirSync(r.home).find(f => f.endsWith('.sock'))!;
    expect(fs.statSync(r.home).mode & 0o77).toBe(0);
    expect(fs.statSync(path.join(r.home, socket)).mode & 0o77).toBe(0);
});

test('edit hook: tells Claude once, goes quiet, and speaks again if it comes back', () => {
    expect(r.run(['hook', 'edit'], event('a')).out).toBe('');
    breakIt();
    const told = JSON.parse(r.run(['hook', 'edit'], event('a')).out).hookSpecificOutput;
    expect(told.hookEventName).toBe('PostToolUse');
    expect(told.additionalContext).toContain('src/checkout.ts:2');
    expect(r.run(['hook', 'edit'], event('a')).out).toBe('');
    r.reset();
    expect(r.run(['hook', 'edit'], event('a')).out).toBe('');
    breakIt();
    expect(r.run(['hook', 'edit'], event('a')).out).toContain('checkout');
});

test('stop hook: holds once, never loops', () => {
    breakIt();
    expect(JSON.parse(r.run(['hook', 'stop'], event('b')).out)).toMatchObject({ decision: 'block' });
    expect(r.run(['hook', 'stop'], event('b')).out).toBe('');
    expect(r.run(['hook', 'stop'], event('c', { stop_hook_active: true })).out).toBe('');
});

test('problems from before the session are not blamed on it', () => {
    breakIt();
    r.run(['hook', 'start'], event('d'));
    expect(r.run(['hook', 'edit'], event('d')).out).toBe('');
    expect(r.run(['hook', 'stop'], event('d')).out).toBe('');
});

test('hooks stay silent outside a repo, for other files and on bad input', () => {
    expect(r.run(['hook', 'edit'], { tool_input: { file_path: '/x.ts' } })).toEqual({ code: 0, out: '' });
    expect(r.run(['hook', 'edit'], { tool_input: { file_path: path.join(r.root, 'README.md') } })).toEqual({ code: 0, out: '' });
    expect(r.run(['hook', 'stop'])).toMatchObject({ code: 0 });
});

test('ignore and unignore', () => {
    breakIt();
    const { findings } = JSON.parse(r.run(['check', '--json']).out);
    for (const f of findings) r.run(['ignore', f.id, 'meant it']);
    expect(r.run(['check'])).toMatchObject({ code: 0 });
    r.run(['unignore', findings[0].id]);
    expect(r.run(['check']).code).toBe(1);
    expect(r.run(['ignore', '--', '../../x']).code).toBe(2);
});

test('push hook: stops a break, lets a clean push through, never replaces an existing hook', () => {
    const remote = path.join(r.home, 'remote.git');
    r.git('init', '-q', '--bare', remote);
    r.git('remote', 'add', 'origin', remote);
    r.git('push', '-q', '-u', 'origin', 'main');
    expect(r.run(['install-hook']).code).toBe(0);
    expect(r.run(['install-hook']).code).toBe(2);
    const push = () => spawnSync('git', ['push', 'origin', 'main'], { cwd: r.root, env: { ...process.env, SENIOR_HOME: r.home }, encoding: 'utf8' });
    breakIt();
    r.git('commit', '-qam', 'break it');
    const stopped = push();
    expect(stopped.status).not.toBe(0);
    expect(stopped.stdout + stopped.stderr).toContain('Push stopped');
    r.git('revert', '--no-edit', 'HEAD');
    expect(push().status).toBe(0);
});

test('review context has the callers and leaves secrets out', async () => {
    breakIt();
    r.write('.env.local', 'API_KEY=do-not-send\n');
    r.write('src/extra.ts', 'export const extra = 1;\n');
    const x = await buildContext(r.root, 'HEAD', await new Engine(r.root).check());
    expect(x.text).toContain('src/checkout.ts:2 in checkout');
    expect(x.text).toContain('1: export const extra = 1;');
    expect(x.text).not.toContain('do-not-send');
    expect(x.left.join()).toContain('.env.local');
});

test('review keeps only claims that survive the second pass and point at a real line', async () => {
    breakIt();
    const fake = path.join(r.home, 'claude');
    const claim = (file: string, line: number, problem: string) => ({ file, line, problem, example: 'e', severity: 'high' });
    fs.writeFileSync(fake, `#!/usr/bin/env node
let s=''; process.stdin.on('data',d=>s+=d).on('end',()=>{
const out = s.includes('## Claims') ? {verdicts:[{index:0,real:true,reason:'yes'},{index:1,real:false,reason:'no'}]}
 : {findings:${JSON.stringify([claim('src/price.ts', 3, 'real'), claim('src/price.ts', 1, 'false alarm'), claim('src/price.ts', 999, 'no such line'), claim('../../etc/passwd', 1, 'outside')])}};
process.stdout.write(JSON.stringify({is_error:false,structured_output:out}));});`, { mode: 0o755 });
    const x = await review(r.root, 'HEAD', await new Engine(r.root).check(), { claude: fake });
    expect(x.findings.map(f => f.line)).toEqual([3]);
    expect(x.rejected.map(f => f.problem)).toEqual(['false alarm']);
});

test('an editor check gives way, but never cancels one from Claude or the command line', async () => {
    process.env.SENIOR_HOME = r.home;
    const { call } = await import('../src/client.js');
    r.run(['stop']);
    breakIt();
    const hook = call<{ status: string }>(r.root, 'check', { quick: true });
    const first = call(r.root, 'check', { yields: true }).catch(e => e);
    const second = call<{ status: string }>(r.root, 'check', { yields: true });
    expect((await hook).status).toBe('broken');
    expect((await second).status).toBe('broken');
    expect(await first).toMatchObject({ superseded: true });
});

test('only so many background processes run at once', async () => {
    const others = [repo(), repo()];
    process.env.SENIOR_MAX_SERVERS = '2';
    const live = () => fs.readdirSync(r.home).filter(f => f.endsWith('.sock')).length;
    try {
        r.run(['stop']);
        for (const o of [r, ...others]) spawnSync('node', [path.join(process.env.SENIOR_ASSETS!, 'senior.mjs'), 'check'], { cwd: o.root, env: { ...process.env, SENIOR_HOME: r.home } });
        for (let i = 0; i < 100 && live() > 2; i++) await new Promise(s => setTimeout(s, 50));
        expect(live()).toBe(2);
    } finally {
        delete process.env.SENIOR_MAX_SERVERS;
        for (const o of others) { spawnSync('node', [path.join(process.env.SENIOR_ASSETS!, 'senior.mjs'), 'stop'], { cwd: o.root, env: { ...process.env, SENIOR_HOME: r.home } }); o.remove(); }
    }
});
