import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { View } from '../impact/controller';

export type PanelMessage = { type: 'ready' | 'fix' | 'review' } | { type: 'ignore'; id: string } | { type: 'open'; file: string; line: number };

/** The detail view. It opens when asked for, and never by itself. */
export class ImpactPanel implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    constructor(private readonly extensionPath: string, private readonly onMessage: (m: PanelMessage) => void) {}

    show(view: View | undefined): void {
        if (this.panel) this.panel.reveal(vscode.ViewColumn.Beside, true);
        else {
            this.panel = vscode.window.createWebviewPanel('seniorPanel', 'Senior', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
            this.panel.webview.onDidReceiveMessage((m: PanelMessage) => this.onMessage(m));
            this.panel.onDidDispose(() => { this.panel = undefined; });
            const html = fs.readFileSync(path.join(this.extensionPath, 'out', 'panel.html'), 'utf8');
            this.panel.webview.html = html.replaceAll('NONCE', crypto.randomBytes(16).toString('hex'));
        }
        if (view) this.update(view);
    }

    update(view: View): void { void this.panel?.webview.postMessage(view); }
    dispose(): void { this.panel?.dispose(); }
}
