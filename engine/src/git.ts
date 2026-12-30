import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function git(root: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 }, (err, out, stderr) =>
            err ? reject(new Error(stderr.trim() || err.message)) : resolve(out));
    });
}

export async function repoRoot(from: string): Promise<string> {
    return fs.realpathSync((await git(from, ['rev-parse', '--show-toplevel'])).trim());
}

const split = (out: string) => out.split('\0').filter(Boolean);

export async function listFiles(root: string): Promise<string[]> {
    const all = split(await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']));
    return [...new Set(all)].filter(f => fs.existsSync(path.join(root, f)));
}

/** Resolves the comparison point. A repo with no commits compares against nothing. */
export async function resolveBase(root: string, ref: string): Promise<string | undefined> {
    try {
        return (await git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
    } catch (e) {
        if (ref === 'HEAD') return undefined;
        throw new Error(`"${ref}" is not a commit in this repo`);
    }
}

export interface Change { file: string; status: 'added' | 'modified' | 'deleted' }

export async function changes(root: string, base: string | undefined): Promise<Change[]> {
    const out: Change[] = [];
    if (base) {
        const parts = split(await git(root, ['diff', '--name-status', '--no-renames', '-z', base]));
        for (let i = 0; i + 1 < parts.length; i += 2) {
            const status = parts[i][0] === 'A' ? 'added' : parts[i][0] === 'D' ? 'deleted' : 'modified';
            out.push({ file: parts[i + 1], status });
        }
    } else {
        for (const file of split(await git(root, ['ls-files', '-z', '--cached']))) out.push({ file, status: 'added' });
    }
    for (const file of split(await git(root, ['ls-files', '-z', '--others', '--exclude-standard']))) {
        out.push({ file, status: 'added' });
    }
    return out;
}

export async function contentAt(root: string, base: string, file: string): Promise<string | undefined> {
    try { return await git(root, ['show', `${base}:${file}`]); } catch { return undefined; }
}

export interface LineRange { start: number; end: number }

/** Line ranges (1-based, in the working copy) touched since `base`. A pure deletion marks the line it sat above. */
export async function changedLines(root: string, base: string | undefined, file: string): Promise<LineRange[] | 'all'> {
    if (!base) return 'all';
    const diff = await git(root, ['diff', '--no-ext-diff', '--no-color', '-U0', base, '--', file]);
    if (!diff) return 'all';
    return [...diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].map(m => {
        const start = Math.max(1, Number(m[1]));
        const count = m[2] === undefined ? 1 : Number(m[2]);
        return { start, end: start + Math.max(count, 1) - 1 };
    });
}
