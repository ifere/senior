import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.js';
import type { Finding } from './types.js';

export interface Session { at: number; baseline: string[]; told: string[]; blocked: string[] }
interface Data { ignored: Record<string, string>; sessions: Record<string, Session>; ai: (Finding & { text: string })[] }

/** Kept inside .git, so it is never committed and each worktree has its own. */
export class State {
    private constructor(private readonly file: string, readonly root: string) {}

    static async open(root: string): Promise<State> {
        const dir = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'senior'])).trim());
        fs.mkdirSync(dir, { recursive: true });
        return new State(path.join(dir, 'state.json'), root);
    }

    read(): Data {
        try { return { ignored: {}, sessions: {}, ai: [], ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; }
        catch { return { ignored: {}, sessions: {}, ai: [] }; }
    }

    private write(change: (d: Data) => void): void {
        const data = this.read();
        change(data);
        const recent = Object.entries(data.sessions).sort((a, b) => b[1].at - a[1].at).slice(0, 30);
        data.sessions = Object.fromEntries(recent);
        const temp = `${this.file}.${process.pid}`;
        fs.writeFileSync(temp, JSON.stringify(data));
        fs.renameSync(temp, this.file);
    }

    ignore(id: string, why: string): void { this.write(d => { d.ignored[id] = why; }); }
    unignore(id: string): void { this.write(d => { delete d.ignored[id]; }); }
    session(id: string): Session | undefined { return this.read().sessions[id]; }
    saveSession(id: string, s: Session): void { this.write(d => { d.sessions[id] = s; }); }
    saveAi(found: Finding[]): void { this.write(d => { d.ai = found.map(f => ({ ...f, text: this.lineText(f) })); }); }

    /** Earlier review results, minus any whose line has since been edited. */
    ai(): Finding[] {
        const { ai, ignored } = this.read();
        return ai.filter(f => !ignored[f.id] && f.text !== '' && this.lineText(f) === f.text).map(({ text: _, ...f }) => f);
    }

    private lineText(f: Finding): string {
        try { return fs.readFileSync(path.join(this.root, f.file), 'utf8').split('\n')[f.line - 1]?.trim() ?? ''; } catch { return ''; }
    }
}
