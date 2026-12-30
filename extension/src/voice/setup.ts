import * as cp from 'node:child_process';
import * as vscode from 'vscode';
import { DaemonManager } from '../daemon/manager';
import type { View } from '../impact/controller';
import { type AnalysisResult, VoiceController } from './controller';
import { MuteState } from './mute-state';

/** macOS only. Elsewhere it stays silent. */
export function speak(text: string): void {
    if (process.platform !== 'darwin') return;
    cp.spawn('say', ['-r', '210', '--', text], { stdio: 'ignore' }).on('error', () => {});
}

function toAnalysis(v: View): AnalysisResult | undefined {
    if (!v.check) return undefined;
    const broken = v.check.findings.length;
    return {
        summary: v.check.changed.slice(0, 5).map(s => `${s.name} changed and is used in ${s.callers.length} places`),
        risk_level: broken ? 'high' : 'low', risk_reasons: v.check.findings.slice(0, 5).map(f => `${f.file}: ${f.message}`),
        impacted_files: [...new Set(v.check.findings.map(f => f.file))].map(p => ({ path: p, score: 1, why: ['broken'] })),
        impacted_symbols: [], suggested_actions: [], confidence: 1,
    };
}

/** The spoken conversation needs the Rust daemon and its models, so it only exists for people who have set those up. */
export function startLegacyVoice(context: vscode.ExtensionContext, output: vscode.OutputChannel, view: () => View | undefined): void {
    let voice: VoiceController | undefined;
    const mute = new MuteState(context);
    context.subscriptions.push(
        vscode.commands.registerCommand('senior.toggleMute', () => mute.toggle()),
        vscode.commands.registerCommand('senior.voiceToggle', async () => {
            if (!vscode.workspace.getConfiguration('senior').get<string>('daemonPath')) {
                void vscode.window.showInformationMessage('Senior: talking to it needs the voice daemon. Set senior.daemonPath; the README explains how to build it.');
                return;
            }
            if (!voice) {
                const manager = new DaemonManager(context, output);
                const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
                bar.show();
                voice = new VoiceController(manager, bar, output, mute);
                context.subscriptions.push(manager, bar, voice);
                if (!await manager.start()) { voice = undefined; return; }
            }
            const v = view();
            const analysis = v && toAnalysis(v);
            if (analysis) voice.setLastAnalysis(analysis);
            await voice.toggle();
        }),
    );
}
