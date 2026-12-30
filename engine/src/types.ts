export interface Place { file: string; line: number; col: number }

/** Something a change broke. `break` is proved by the compiler; `ai` is a reviewer's opinion that survived a second check. */
export interface Finding extends Place {
    id: string;
    kind: 'break' | 'ai';
    severity: 'high' | 'medium';
    endLine: number;
    endCol: number;
    code: string;
    message: string;
    /** The edit that caused it, when we can tell. */
    cause?: Place & { symbol: string; before?: string; after?: string };
}

export interface Caller extends Place { inside: string; test: boolean; text: string }

export interface ChangedSymbol extends Place {
    name: string;
    kind: string;
    /** Only set when the outward shape changed. */
    before?: string;
    after?: string;
    removed?: boolean;
    callers: Caller[];
}

export interface CheckResult {
    /** clear: checked, nothing broke. broken: something did. unchecked: we could not tell, so say so. */
    status: 'clear' | 'broken' | 'unchecked' | 'nothing-changed';
    findings: Finding[];
    changed: ChangedSymbol[];
    changedFiles: string[];
    /** Files that might be affected but were not reached within the time allowed. */
    notReached: number;
    /** Why anything was left unchecked. */
    notes: string[];
    ms: number;
}
