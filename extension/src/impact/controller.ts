import * as path from 'node:path';
import * as vscode from 'vscode';
import { type CheckResult, type Finding, State, call, repoRoot, review } from '../../../engine/src/lib';

export const CODE_FILE = /\.(?:[cm]?tsx?|[cm]?jsx?|py|go|rs)$/;

export interface View {
    root: string;
    check?: CheckResult;
    ai: Finding[];
    busy: 'checking' | 'reviewing' | undefined;
    /** Set when the last check failed. Never show an old "all clear" in its place. */
    error?: string;
}

/** Runs checks for one repo and tells whoever is listening. It holds no UI of its own. */
export class ImpactController implements vscode.Disposable {
    readonly view: View;
    private readonly changed = new vscode.EventEmitter<View>();
    readonly onChange = this.changed.event;
    private timer: NodeJS.Timeout | undefined;
    private run = 0;
    private reviewing: AbortController | undefined;

    private constructor(readonly root: string, private readonly state: State, private readonly log: (m: string) => void) {
        this.view = { root, ai: state.ai(), busy: undefined };
    }

    static async open(folder: string, log: (m: string) => void): Promise<ImpactController | undefined> {
        let root: string;
        try { root = await repoRoot(folder); } catch { return undefined; }
        return new ImpactController(root, await State.open(root), log);
    }

    owns(file: string): boolean { return CODE_FILE.test(file) && file.startsWith(this.root + path.sep) && !file.includes(`${path.sep}node_modules${path.sep}`); }

    schedule(delay: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.checkNow(), delay);
    }

    async checkNow(): Promise<void> {
        const mine = ++this.run;
        const publish = (r: CheckResult) => {
            if (mine !== this.run) return;
            const { ignored } = this.state.read();
            const findings = r.findings.filter(f => !ignored[f.id]);
            const status = r.status === 'broken' && !findings.length ? (r.notReached || r.notes.length ? 'unchecked' : 'clear') : r.status;
            this.set({ check: { ...r, findings, status }, ai: this.state.ai(), error: undefined });
        };
        this.set({ busy: 'checking' });
        try {
            publish(await call<CheckResult>(this.root, 'check', { stream: true, yields: true }, { onPartial: publish, timeoutMs: 180_000 }));
        } catch (e) {
            if (mine !== this.run) return;
            // Claude Code or the command line needed the checker first. Pick up again afterwards.
            if ((e as { superseded?: boolean }).superseded) { this.schedule(1000); return; }
            this.log(`check failed: ${(e as Error).message}`);
            this.set({ check: undefined, error: (e as Error).message });
        } finally {
            if (mine === this.run) this.set({ busy: undefined });
        }
    }

    async reviewNow(model: string, claude: string): Promise<{ found: number; left: string[] }> {
        this.reviewing?.abort();
        const abort = this.reviewing = new AbortController();
        this.set({ busy: 'reviewing' });
        try {
            const check = this.view.check ?? await call<CheckResult>(this.root, 'check', {}, { timeoutMs: 180_000 });
            const r = await review(this.root, 'HEAD', check, { model, claude: claude || undefined, signal: abort.signal, log: this.log });
            this.state.saveAi(r.findings);
            this.set({ ai: this.state.ai() });
            return { found: this.view.ai.length, left: r.left };
        } finally {
            if (this.reviewing === abort) this.set({ busy: undefined });
        }
    }

    ignore(id: string): void {
        this.state.ignore(id, 'ignored in the editor');
        const drop = (f: Finding) => f.id !== id;
        const check = this.view.check && { ...this.view.check, findings: this.view.check.findings.filter(drop) };
        if (check && check.status === 'broken' && !check.findings.length) check.status = check.notReached || check.notes.length ? 'unchecked' : 'clear';
        this.set({ check, ai: this.view.ai.filter(drop) });
    }

    private set(part: Partial<View>): void {
        Object.assign(this.view, part);
        this.changed.fire(this.view);
    }

    dispose(): void {
        clearTimeout(this.timer);
        this.run++;
        this.reviewing?.abort();
        this.changed.dispose();
    }
}
