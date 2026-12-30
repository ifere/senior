import path from 'node:path';
import { call } from './client.js';
import { repoRoot } from './git.js';
import { CODE } from './project.js';
import { State } from './state.js';
import { OTHER_LANGUAGES } from './treesitter.js';
import type { CheckResult, Finding } from './types.js';

const SHOWN = 12;

export function list(findings: Finding[], shown = SHOWN): string {
    const lines = findings.slice(0, shown).map(f => {
        const why = f.cause && !(f.cause.file === f.file && f.cause.line === f.line) ? ` (from ${f.cause.symbol} in ${f.cause.file}:${f.cause.line})` : '';
        return `- ${f.file}:${f.line} ${f.message}${why} [${f.id}]`;
    });
    if (findings.length > shown) lines.push(`- and ${findings.length - shown} more${shown === SHOWN ? '; run \`senior check\` to see them' : ''}`);
    return lines.join('\n');
}

interface Input { hook_event_name?: string; session_id?: string; cwd?: string; stop_hook_active?: boolean; tool_input?: { file_path?: string; notebook_path?: string } }

/** Returns what to print for Claude Code, or nothing. A hook that fails must never get in the way of the work. */
export async function hook(event: string, input: Input): Promise<string | undefined> {
    const edited = input.tool_input?.file_path;
    if (event === 'edit' && !(edited && (CODE.test(edited) || OTHER_LANGUAGES.test(edited)))) return;
    let root: string;
    try { root = await repoRoot(edited ? path.dirname(edited) : input.cwd ?? process.cwd()); } catch { return; }
    const state = await State.open(root);
    const id = input.session_id ?? 'unknown';

    if (event === 'start') {
        // Whatever is already broken when the session opens is not this session's doing.
        if (state.session(id)) return;
        const r = await call<CheckResult>(root, 'check', { budgetMs: 60_000 }, { timeoutMs: 100_000 });
        if (!state.session(id)) state.saveSession(id, { at: Date.now(), baseline: r.findings.map(f => f.id), told: [], blocked: [] });
        await call(root, 'warm', {}, { timeoutMs: 100_000 });
        return;
    }

    const session = state.session(id) ?? { at: Date.now(), baseline: [], told: [], blocked: [] };
    const { ignored } = state.read();
    const open = (r: CheckResult) => r.findings.filter(f => !ignored[f.id] && !session.baseline.includes(f.id));

    if (event === 'edit') {
        const r = await call<CheckResult>(root, 'check', { quick: true }, { timeoutMs: 15_000 });
        const fresh = open(r).filter(f => !session.told.includes(f.id));
        // Forget what has been fixed, so it is reported again if it comes back.
        const still = new Set(r.findings.map(f => f.id));
        session.told = [...session.told.filter(t => still.has(t)), ...fresh.map(f => f.id)];
        state.saveSession(id, { ...session, at: Date.now() });
        if (!fresh.length) return;
        return JSON.stringify({ hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: `Senior: that edit leaves ${fresh.length} ${fresh.length === 1 ? 'place' : 'places'} broken.\n${list(fresh)}\nIf you are part-way through a change, carry on and fix these as you go.`,
        } });
    }

    if (event === 'stop') {
        if (input.stop_hook_active) return;
        const r = await call<CheckResult>(root, 'check', { budgetMs: 20_000 }, { timeoutMs: 40_000 });
        const left = open(r).filter(f => !session.blocked.includes(f.id));
        if (!left.length) return;
        state.saveSession(id, { ...session, at: Date.now(), blocked: [...session.blocked, ...left.map(f => f.id)] });
        return JSON.stringify({
            decision: 'block',
            reason: `Senior: ${left.length} ${left.length === 1 ? 'place is' : 'places are'} still broken by uncommitted changes in this repo.\n${list(left)}\nFix the ones your changes caused. If one is not yours or is intended, leave it and tell the user.`,
        });
    }
    return;
}
