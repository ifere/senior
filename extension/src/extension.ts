import * as path from 'node:path';
import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { CODE_FILE, ImpactController, type View } from './impact/controller';
import { IgnoreAction, buildDiagnostics } from './impact/diagnostics';
import { CallerLens } from './impact/lens';
import { Announcer, light } from './impact/status';
import { ImpactPanel } from './ui/panel';
import { speak, startLegacyVoice } from './voice/setup';

const LANGUAGES = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'];
const SAVE_DELAY = 300;
/** Longer, because other tools and git often change many files at once. */
const DISK_DELAY = 900;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    process.env.SENIOR_ASSETS = path.join(context.extensionPath, 'out', 'engine');
    const output = vscode.window.createOutputChannel('Senior');
    const log = (m: string) => output.appendLine(m);
    const setting = <T>(key: string, fallback: T) => vscode.workspace.getConfiguration('senior').get<T>(key, fallback);

    const repos = new Map<string, ImpactController>();
    let active: ImpactController | undefined;
    const find = (file: string) => [...repos.values()].filter(c => c.owns(file)).sort((a, b) => b.root.length - a.root.length)[0];

    const marks = vscode.languages.createDiagnosticCollection('senior');
    const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    bar.command = 'senior.showPanel';
    const lens = new CallerLens(find);
    const announcers = new Map<string, Announcer>();
    const panel = new ImpactPanel(context.extensionPath, m => {
        if (m.type === 'ready') { if (active) panel.update(active.view); }
        else if (m.type === 'open') void open(m.file, m.line);
        else if (m.type === 'ignore') void vscode.commands.executeCommand('senior.ignore', m.id);
        else if (m.type === 'review') void vscode.commands.executeCommand('senior.review');
        else if (m.type === 'fix') void vscode.commands.executeCommand('senior.fix');
    });

    async function open(file: string, line: number): Promise<void> {
        if (!active) return;
        const at = new vscode.Position(line - 1, 0);
        await vscode.window.showTextDocument(vscode.Uri.file(path.join(active.root, file)), { selection: new vscode.Range(at, at), viewColumn: vscode.ViewColumn.One });
    }

    function drawMarks(): void {
        const openFiles = new Set(vscode.window.tabGroups.all.flatMap(g => g.tabs)
            .map(t => t.input instanceof vscode.TabInputText ? t.input.uri.fsPath : ''));
        marks.clear();
        for (const c of repos.values()) {
            for (const [file, list] of buildDiagnostics(c.view, f => openFiles.has(f))) marks.set(vscode.Uri.file(file), list);
        }
    }

    function draw(c: ImpactController, view: View): void {
        drawMarks();
        if (!view.busy) lens.changed();
        const news = announcers.get(c.root)!.next(view);
        if (news) {
            if (setting('voice', false)) speak(news.voice);
            if (setting('popups', true)) void announce(c, news.text, news.first);
        }
        if (c !== active) return;
        const l = light(view);
        bar.text = l.text;
        bar.tooltip = l.tooltip;
        bar.backgroundColor = l.colour && new vscode.ThemeColor(`statusBarItem.${l.colour}Background`);
        panel.update(view);
    }

    async function announce(c: ImpactController, text: string, first: string): Promise<void> {
        const choice = await vscode.window.showWarningMessage(text, 'Show me', 'Fix with Claude');
        if (!choice) return;
        active = c;
        if (choice === 'Fix with Claude') { await vscode.commands.executeCommand('senior.fix'); return; }
        const f = c.view.check?.findings.find(f => f.id === first);
        if (f) await open(f.file, f.line);
        panel.show(c.view);
    }

    async function add(folder: string): Promise<void> {
        const c = await ImpactController.open(folder, log);
        if (!c || repos.has(c.root)) { c?.dispose(); return; }
        repos.set(c.root, c);
        announcers.set(c.root, new Announcer());
        active ??= c;
        c.onChange(v => draw(c, v));
        c.schedule(0);
    }

    const focus = (e: vscode.TextEditor | undefined) => {
        const c = e && find(e.document.fileName);
        if (c && c !== active) { active = c; draw(c, c.view); }
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,go,rs}');
    const onDisk = (u: vscode.Uri) => find(u.fsPath)?.schedule(DISK_DELAY);

    context.subscriptions.push(
        output, marks, bar, panel, watcher,
        watcher.onDidChange(onDisk), watcher.onDidCreate(onDisk), watcher.onDidDelete(onDisk),
        vscode.workspace.onDidSaveTextDocument(d => {
            if (!CODE_FILE.test(d.fileName)) return;
            const c = find(d.fileName);
            c?.schedule(SAVE_DELAY);
            if (c && setting<string>('aiReview', 'manual') === 'onSave') void vscode.commands.executeCommand('senior.reviewSoon');
        }),
        vscode.window.onDidChangeActiveTextEditor(focus),
        vscode.window.tabGroups.onDidChangeTabs(drawMarks),
        vscode.workspace.onDidChangeWorkspaceFolders(e => { for (const f of e.added) void add(f.uri.fsPath); }),
        vscode.languages.registerCodeLensProvider(LANGUAGES.map(language => ({ language, scheme: 'file' })), lens),
        vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new IgnoreAction(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
        { dispose: () => { for (const c of repos.values()) c.dispose(); } },
    );
    registerCommands(context, { current: () => active, panel, lens, setting, log });
    startLegacyVoice(context, output, () => active?.view);

    bar.text = '$(circle-outline) Senior';
    bar.show();
    await Promise.all((vscode.workspace.workspaceFolders ?? []).map(f => add(f.uri.fsPath)));
    focus(vscode.window.activeTextEditor);
}

export function deactivate(): void { /* everything is disposed through context.subscriptions */ }
