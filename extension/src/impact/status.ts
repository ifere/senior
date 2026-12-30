import type { Finding } from '../../../engine/src/types';
import type { View } from './controller';

const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export interface Light { text: string; tooltip: string; colour: 'error' | 'warning' | undefined }

/** The status bar item. "Not checked" is its own state, so silence is never mistaken for a pass. */
export function light(v: View): Light {
    const spin = v.busy ? '$(sync~spin) ' : '';
    if (v.error) return { text: `${spin || '$(question) '}Senior: not checked`, tooltip: `The last check failed: ${v.error}`, colour: 'warning' };
    if (!v.check) return { text: `${spin || '$(circle-outline) '}Senior`, tooltip: 'Nothing checked yet', colour: undefined };
    const broken = v.check.findings.length;
    if (broken) return { text: `${spin || '$(error) '}${broken} broken`, tooltip: `Your changes break ${count(broken, 'place')}. Click to see them.`, colour: 'error' };
    if (v.ai.length) return { text: `${spin || '$(warning) '}${count(v.ai.length, 'warning')}`, tooltip: 'From the last AI review. Click to see them.', colour: 'warning' };
    if (v.check.status === 'unchecked') {
        const why = [v.check.notReached ? `${count(v.check.notReached, 'file')} still to check` : '', ...v.check.notes].filter(Boolean).join('; ');
        return { text: `${spin || '$(question) '}Senior: partly checked`, tooltip: why, colour: undefined };
    }
    return { text: `${spin || '$(check) '}Senior`, tooltip: v.check.status === 'clear' ? 'Your changes break nothing we can prove.' : 'No code changes.', colour: undefined };
}

/** Decides when a pop-up is worth it: a change that broke other files, once per change until it is fixed. */
export class Announcer {
    private readonly told = new Set<string>();

    next(v: View): { text: string; first: string; voice: string } | undefined {
        // Keep what was told while a check is failing, so recovering does not repeat it.
        if (!v.check) return undefined;
        const away = v.check.findings.filter(f => f.cause && f.cause.file !== f.file);
        const causes = new Map<string, Finding>(away.map(f => [`${f.cause!.file}\0${f.cause!.symbol}`, f] as const));
        if (v.check.notReached === 0) for (const t of this.told) if (!causes.has(t)) this.told.delete(t);
        const fresh = [...causes].filter(([k]) => !this.told.has(k));
        if (!fresh.length) return undefined;
        for (const [k] of fresh) this.told.add(k);
        const names = [...new Set(fresh.map(([, f]) => f.cause!.symbol))];
        const mine = away.filter(f => names.includes(f.cause!.symbol));
        const files = new Set(mine.map(f => f.file)).size;
        const who = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ');
        return {
            text: `Your change to ${who} breaks ${count(mine.length, 'place')} in ${count(files, 'other file')}.`,
            first: mine[0].id, voice: `That change to ${who} breaks ${count(mine.length, 'place')}.`,
        };
    }
}
