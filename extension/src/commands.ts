import * as vscode from 'vscode';
import type { Finding } from '../../engine/src/lib';
import type { ImpactController } from './impact/controller';
import type { CallerLens } from './impact/lens';
import type { ImpactPanel } from './ui/panel';
import { speak } from './voice/setup';

interface Parts {
    current(): ImpactController | undefined;
    panel: ImpactPanel;
    lens: CallerLens;
    setting<T>(key: string, fallback: T): T;
    log(m: string): void;
}

const CONSENT = 'senior.aiConsent';
const REVIEW_DELAY = 20_000;

/** What "Fix with Claude" asks for. */
export function fixPrompt(findings: Finding[]): string {
    const lines = findings.slice(0, 40).map(f => `- ${f.file}:${f.line} ${f.message}${f.cause ? ` (caused by the change to ${f.cause.symbol} in ${f.cause.file}:${f.cause.line})` : ''}`);
    const more = findings.length > 40 ? `\n- and ${findings.length - 40} more; the type checker will list them` : '';
    return `My uncommitted changes broke these places. Update them to match the change I made. Do not undo my change. If a fix needs a decision from me, ask.\n\n${lines.join('\n')}${more}`;
}

export function registerCommands(context: vscode.ExtensionContext, p: Parts): void {
    let soon: NodeJS.Timeout | undefined;

    async function allowed(): Promise<boolean> {
        if (context.globalState.get<boolean>(CONSENT)) return true;
        const yes = 'Send and review';
        const answer = await vscode.window.showInformationMessage('Review with AI?', {
            modal: true, detail: 'This sends your uncommitted changes, and the code that uses them, to Claude through your Claude Code login. Claude can also read other files in this repo while it reviews. The normal checks never send anything.',
        }, yes);
        if (answer !== yes) return false;
        await context.globalState.update(CONSENT, true);
        return true;
    }

    async function review(quiet: boolean): Promise<void> {
        const c = p.current();
        if (!c) { if (!quiet) void vscode.window.showInformationMessage('Senior: open a git repo first.'); return; }
        if (quiet ? !context.globalState.get<boolean>(CONSENT) : !await allowed()) return;
        try {
            const { found, left } = await c.reviewNow(p.setting('reviewModel', 'sonnet'), p.setting('claudePath', ''));
            if (left.length) p.log(`not reviewed: ${left.join(', ')}`);
            const skipped = left.length ? ` ${left.length} file${left.length === 1 ? ' was' : 's were'} not included; see the Senior output.` : '';
            if (found) p.panel.show(c.view);
            else if (!quiet) void vscode.window.showInformationMessage(`Senior: the review found no problems.${skipped}`);
        } catch (e) {
            if ((e as Error).name === 'AbortError') return;
            p.log((e as Error).message);
            if (!quiet) void vscode.window.showErrorMessage(`Senior: ${(e as Error).message}`);
        }
    }

    const on = (id: string, run: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, run));
    on('senior.check', async () => { await p.current()?.checkNow(); p.panel.show(p.current()?.view); });
    on('senior.showPanel', () => p.panel.show(p.current()?.view));
    on('senior.review', () => review(false));
    on('senior.reviewSoon', () => { clearTimeout(soon); soon = setTimeout(() => void review(true), REVIEW_DELAY); });
    on('senior.ignore', (id: string) => p.current()?.ignore(id));
    on('senior.showCallers', (file: string, name: string, line: number) => p.lens.show(file, name, line));
    on('senior.fix', () => {
        const c = p.current();
        const found = c?.view.check?.findings ?? [];
        if (!c || !found.length) { void vscode.window.showInformationMessage('Senior: nothing is broken.'); return; }
        // Passed as one argument, so nothing in a message can be run as a command.
        vscode.window.createTerminal({ name: 'Senior: fix', cwd: c.root, shellPath: p.setting('claudePath', '') || 'claude', shellArgs: [fixPrompt(found)] }).show();
    });
    on('senior.speakAnalysis', () => {
        const v = p.current()?.view;
        const n = v?.check?.findings.length;
        speak(!v?.check ? 'Nothing has been checked yet.' : n ? `${n} ${n === 1 ? 'place is' : 'places are'} broken.` : v.check.status === 'unchecked' ? 'Nothing found broken, but not everything was checked.' : 'Nothing is broken.');
    });
    context.subscriptions.push({ dispose: () => clearTimeout(soon) });
}
