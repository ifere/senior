import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Caller, call } from '../../../engine/src/lib';
import type { ImpactController } from './controller';

interface Row { name: string; line: number; callers: number; tests: number; files: number }
type Found = { file: string; line: number; col: number; callers: Caller[] }[];

/** "14 uses in 9 files, 2 in tests" above each function that something uses. */
export class CallerLens implements vscode.CodeLensProvider {
    private readonly refresh = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.refresh.event;
    constructor(private readonly find: (file: string) => ImpactController | undefined) {}

    changed(): void { this.refresh.fire(); }

    async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
        const c = this.find(doc.fileName);
        // Counts come from the saved file, so mid-edit they would sit on the wrong lines.
        if (!c || doc.isDirty || !vscode.workspace.getConfiguration('senior').get('callerCounts', true)) return [];
        const file = path.relative(c.root, doc.fileName).split(path.sep).join('/');
        let rows: Row[];
        try { rows = await call<Row[]>(c.root, 'outline', { file }); } catch { return []; }
        return rows.filter(r => r.callers + r.tests > 0).map(r => new vscode.CodeLens(new vscode.Range(r.line - 1, 0, r.line - 1, 0), {
            title: label(r), command: 'senior.showCallers', arguments: [file, r.name, r.line],
        }));
    }

    async show(file: string, name: string, line: number): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        const c = editor && this.find(editor.document.fileName);
        if (!editor || !c) return;
        const found = await call<Found>(c.root, 'callers', { name, file });
        const target = found.find(f => f.line === line) ?? found[0];
        if (!target) return;
        const places = target.callers.map(u => new vscode.Location(vscode.Uri.file(path.join(c.root, u.file)), new vscode.Position(u.line - 1, u.col - 1)));
        await vscode.commands.executeCommand('editor.action.showReferences', editor.document.uri, new vscode.Position(line - 1, target.col - 1), places);
    }
}

export function label(r: Row): string {
    const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
    if (!r.callers) return `used only in tests (${r.tests})`;
    return `${n(r.callers, 'use')} in ${n(r.files, 'file')}, ${r.tests ? `${r.tests} in tests` : 'no tests'}`;
}
