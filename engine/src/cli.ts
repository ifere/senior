import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { call } from './client.js';
import { git, repoRoot, resolveBase } from './git.js';
import { hook, list } from './hook.js';
import { buildContext, review } from './review.js';
import { serve } from './server.js';
import { downloadModel, modelReady, similar } from './similar.js';
import { State } from './state.js';
import type { Caller, CheckResult } from './types.js';

const HELP = `senior: see what your change breaks

  senior check [--base <commit>] [--quick]    What did my uncommitted changes break?
  senior callers <name> [--file f] [--depth n] Who uses this?
  senior review [--base <commit>]             AI review of the change (sends code to Claude)
  senior context [--base <commit>]            The change plus the code that uses it
  senior similar "<words>" | <file:function>  Have we already written this?
  senior ignore <id> [reason]                 Stop reporting one finding (undo with unignore)
  senior install-hook                         Check before every git push in this repo
  senior stop                                 Stop the background process

Add --json to check, callers, review or similar.
Exit codes: 0 nothing broken, 1 something is broken, 2 could not check.`;

// Someone piping into `head` closes early; that is not an error.
process.stdout.on('error', () => process.exit(0));
const say = (s: string) => process.stdout.write(s + '\n');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function describe(r: CheckResult, ignored = 0): string {
    const out: string[] = [];
    if (r.status === 'nothing-changed') return 'No code changes to check.';
    if (r.findings.length) out.push(`${plural(r.findings.length, 'place')} broken:`, list(r.findings, 200));
    else if (r.status === 'clear') out.push('Nothing broken.');
    else out.push('Nothing found broken, but not everything was checked.');
    for (const s of r.changed.filter(s => s.callers.length).slice(0, 10)) {
        const tests = s.callers.filter((c: Caller) => c.test).length;
        const files = new Set(s.callers.map((c: Caller) => c.file)).size;
        out.push(`${s.name} (${s.file}:${s.line}) ${s.removed ? 'was removed' : s.before ? 'changed shape' : 'changed inside'}: ${plural(s.callers.length, 'use')} in ${plural(files, 'file')}, ${tests ? plural(tests, 'use') + ' in tests' : 'no tests'}`);
    }
    if (r.notReached) out.push(`Not checked: ${plural(r.notReached, 'file')} further away.`);
    for (const n of r.notes) out.push(`Note: ${n}`);
    if (ignored) out.push(`${plural(ignored, 'finding')} ignored.`);
    return out.join('\n');
}

async function filtered(root: string, r: CheckResult): Promise<{ r: CheckResult; ignored: number }> {
    const { ignored } = (await State.open(root)).read();
    const findings = r.findings.filter(f => !ignored[f.id]);
    const status = r.status === 'broken' && !findings.length ? (r.notReached || r.notes.length ? 'unchecked' : 'clear') : r.status;
    return { r: { ...r, findings, status }, ignored: r.findings.length - findings.length };
}

async function pushBase(root: string): Promise<string | undefined> {
    for (const ref of ['@{upstream}', 'origin/HEAD', 'origin/main', 'origin/master']) {
        try { return (await git(root, ['merge-base', 'HEAD', ref])).trim(); } catch { /* try the next */ }
    }
    return undefined;
}

const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s; };

async function main(): Promise<number> {
    const { values: v, positionals: [command, ...rest] } = parseArgs({
        allowPositionals: true,
        options: {
            base: { type: 'string' }, json: { type: 'boolean' }, quick: { type: 'boolean' }, file: { type: 'string' },
            depth: { type: 'string' }, model: { type: 'string' }, help: { type: 'boolean', short: 'h' }, download: { type: 'boolean' },
        },
    });
    if (!command || v.help) { say(HELP); return 0; }
    if (command === 'serve') { await serve(rest[0]); return -1; }
    if (command === 'hook') {
        try {
            const out = await hook(rest[0], JSON.parse(await readStdin() || '{}'));
            if (out) say(out);
        } catch (e) {
            if (process.env.SENIOR_DEBUG) process.stderr.write(`senior hook: ${(e as Error).stack}\n`);
        }
        return 0;
    }
    const root = await repoRoot(process.cwd());
    const base = v.base ?? 'HEAD';
    switch (command) {
        case 'check': {
            const { r, ignored } = await filtered(root, await call<CheckResult>(root, 'check', { base, quick: v.quick }, { timeoutMs: 300_000 }));
            say(v.json ? JSON.stringify(r) : describe(r, ignored));
            return r.findings.length ? 1 : 0;
        }
        case 'callers': {
            if (!rest[0]) throw new Error('which function? e.g. senior callers useToast');
            const file = v.file && path.relative(root, path.resolve(v.file));
            const found = await call<{ file: string; line: number; name: string; callers: (Caller & { depth: number })[] }[]>(root, 'callers', { name: rest[0], file, depth: Number(v.depth) || 1 });
            if (v.json) { say(JSON.stringify(found)); return 0; }
            if (!found.length) { say(`No function, class or type called ${rest[0]} in TypeScript or JavaScript here.`); return 0; }
            for (const d of found) {
                say(`${d.name} (${d.file}:${d.line}): ${plural(d.callers.length, 'use')}`);
                for (const c of d.callers) say(`${'  '.repeat(c.depth)}${c.file}:${c.line} in ${c.inside}${c.test ? ' [test]' : ''}  ${c.text.slice(0, 100)}`);
            }
            return 0;
        }
        case 'context': {
            const r = await call<CheckResult>(root, 'check', { base }, { timeoutMs: 300_000 });
            say((await buildContext(root, base, r)).text);
            return 0;
        }
        case 'review': {
            const { r } = await filtered(root, await call<CheckResult>(root, 'check', { base }, { timeoutMs: 300_000 }));
            if (!r.changedFiles.length) { say('No changes to review.'); return 0; }
            const state = await State.open(root);
            const result = await review(root, base, r, { model: v.model ?? process.env.SENIOR_MODEL, claude: process.env.SENIOR_CLAUDE, log: m => process.stderr.write(m + '\n') });
            result.findings = result.findings.filter(f => !state.read().ignored[f.id]);
            state.saveAi(result.findings);
            if (v.json) say(JSON.stringify({ ...result, breaks: r.findings }));
            else {
                if (r.findings.length) say(`${plural(r.findings.length, 'place')} broken:\n${list(r.findings)}\n`);
                say(result.findings.length ? `${plural(result.findings.length, 'problem')} found by the review:\n${list(result.findings)}` : 'The review found no problems.');
                if (result.rejected.length) say(`${plural(result.rejected.length, 'other claim')} did not hold up when checked.`);
                if (result.left.length) say(`Not reviewed: ${result.left.join(', ')}`);
            }
            return r.findings.length || result.findings.length ? 1 : 0;
        }
        case 'similar': {
            if (v.download) { await downloadModel(); say('Model ready.'); if (!rest[0]) return 0; }
            if (!modelReady()) { say('This needs a 64 MB model that runs on your computer. Get it with: senior similar --download'); return 2; }
            if (!rest[0]) throw new Error('describe what you are looking for, or give file:function');
            const found = await similar(root, rest.join(' '));
            say(v.json ? JSON.stringify(found) : found.map(m => `${m.score.toFixed(2)}  ${m.file}:${m.line}  ${m.name}`).join('\n') || 'Nothing similar.');
            return 0;
        }
        case 'ignore':
        case 'unignore': {
            if (!/^[0-9a-f]{10}$/.test(rest[0] ?? '')) throw new Error('give the id shown in brackets after the finding');
            const state = await State.open(root);
            if (command === 'ignore') state.ignore(rest[0], rest.slice(1).join(' ')); else state.unignore(rest[0]);
            say(command === 'ignore' ? `Ignored. Undo with: senior unignore ${rest[0]}` : 'It will be reported again.');
            return 0;
        }
        case 'gate': {
            const from = await pushBase(root) ?? await resolveBase(root, 'HEAD');
            const { r } = await filtered(root, await call<CheckResult>(root, 'check', { base: from }, { timeoutMs: 300_000 }));
            if (!r.findings.length) return 0;
            say(`Push stopped. ${describe(r)}\nPush anyway with: git push --no-verify`);
            return 1;
        }
        case 'install-hook': {
            const file = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'hooks/pre-push'])).trim());
            const self = path.join(path.dirname(fs.realpathSync(process.argv[1])), 'senior.mjs');
            const line = `"${process.execPath}" "${self}" gate`;
            if (fs.existsSync(file)) { say(`${file} already exists, so it was left alone. Add this line to it:\n${line} || exit 1`); return 2; }
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // Only a real break (exit 1) stops the push. If Senior itself fails, the push goes ahead.
            fs.writeFileSync(file, `#!/bin/sh\n# Added by Senior. Delete this file to remove it.\n[ -f "${self}" ] || exit 0\n${line}\n[ $? -eq 1 ] && exit 1\nexit 0\n`, { mode: 0o755 });
            say(`Senior now checks before each push. Remove it by deleting ${file}`);
            return 0;
        }
        case 'stop':
            try { await call(root, 'stop', {}, { start: false, timeoutMs: 3000 }); } catch { /* was not running */ }
            say('Stopped.');
            return 0;
        default: say(HELP); return 2;
    }
}

main().then(code => { if (code >= 0) process.exitCode = code; }, e => { process.stderr.write(`senior: ${e.message}\n`); process.exitCode = 2; });
