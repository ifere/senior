import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Finding } from '../../../engine/src/types';
import type { View } from './controller';

const range = (f: Pick<Finding, 'line' | 'col'> & Partial<Finding>) =>
    new vscode.Range(f.line - 1, f.col - 1, (f.endLine ?? f.line) - 1, (f.endCol ?? f.col + 1) - 1);
const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/**
 * Squiggles and Problems entries. The editor already marks type errors in files that are open,
 * so for those we mark only the edit that caused them and avoid showing everything twice.
 */
export function buildDiagnostics(view: View, isOpen: (file: string) => boolean): Map<string, vscode.Diagnostic[]> {
    const out = new Map<string, vscode.Diagnostic[]>();
    const add = (file: string, d: vscode.Diagnostic) => {
        const full = path.join(view.root, file);
        d.source = 'Senior';
        out.set(full, [...(out.get(full) ?? []), d]);
    };
    const byCause = new Map<string, Finding[]>();
    for (const f of view.check?.findings ?? []) {
        if (!isOpen(path.join(view.root, f.file))) {
            const d = new vscode.Diagnostic(range(f), f.message, vscode.DiagnosticSeverity.Error);
            d.code = f.id;
            if (f.cause) d.relatedInformation = [new vscode.DiagnosticRelatedInformation(
                new vscode.Location(vscode.Uri.file(path.join(view.root, f.cause.file)), range(f.cause)), `caused by the change to ${f.cause.symbol}`)];
            add(f.file, d);
        }
        if (f.cause && f.cause.file !== f.file) {
            const key = `${f.cause.file}\0${f.cause.symbol}`;
            byCause.set(key, [...(byCause.get(key) ?? []), f]);
        }
    }
    for (const list of byCause.values()) {
        const cause = list[0].cause!;
        const files = new Set(list.map(f => f.file)).size;
        const at = new vscode.Range(cause.line - 1, cause.col - 1, cause.line - 1, cause.col - 1 + cause.symbol.length);
        const d = new vscode.Diagnostic(at, `Your change to ${cause.symbol} breaks ${count(list.length, 'place')} in ${count(files, 'file')}.`, vscode.DiagnosticSeverity.Warning);
        d.relatedInformation = list.slice(0, 20).map(f => new vscode.DiagnosticRelatedInformation(
            new vscode.Location(vscode.Uri.file(path.join(view.root, f.file)), range(f)), f.message));
        add(cause.file, d);
    }
    for (const f of view.ai) {
        const d = new vscode.Diagnostic(range(f), f.message, f.severity === 'high' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
        d.code = f.id;
        add(f.file, d);
    }
    return out;
}

/** The lightbulb on a finding. */
export class IgnoreAction implements vscode.CodeActionProvider {
    provideCodeActions(_d: vscode.TextDocument, _r: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
        return context.diagnostics.filter(d => d.source === 'Senior' && d.code).map(d => {
            const a = new vscode.CodeAction('Senior: ignore this finding', vscode.CodeActionKind.QuickFix);
            a.diagnostics = [d];
            a.command = { command: 'senior.ignore', title: 'Ignore', arguments: [String(d.code)] };
            return a;
        });
    }
}
