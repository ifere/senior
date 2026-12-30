import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { type Change, type LineRange, changedLines, changes, contentAt, listFiles, resolveBase } from './git.js';
import { CODE, type Diag, Project, loadConfig, looseOptions } from './project.js';
import { type Named, declarations, dependants, findUses, importerMap, kindOf, signature } from './refs.js';
import { OTHER_LANGUAGES, checkOther } from './treesitter.js';
import type { Caller, ChangedSymbol, CheckResult, Finding } from './types.js';

const MAX_FILE = 1_000_000;
const pause = () => new Promise<void>(r => setImmediate(r));

export class Superseded extends Error { constructor() { super('a newer check replaced this one'); } }

export interface CheckOptions {
    base?: string;
    /** Stop after the quick pass: edited files, plus every statement that mentions what changed. */
    quick?: boolean;
    budgetMs?: number;
    cancelled?: () => boolean;
    /** Called with the quick pass's answer while the full sweep carries on. */
    onQuick?: (partial: CheckResult) => void;
}

/** Holds the parsed code of one repo so that repeat checks only redo what changed. */
export class Engine {
    private projects = new Map<string, Project>();
    constructor(readonly root: string) {}

    private rel = (f: string) => path.relative(this.root, f).split(path.sep).join('/');
    private abs = (f: string) => path.join(this.root, f);

    async check(options: CheckOptions = {}): Promise<CheckResult> {
        const t0 = Date.now();
        const base = await resolveBase(this.root, options.base ?? 'HEAD');
        const all = await changes(this.root, base);
        const usable = (c: Change) => !/(^|\/)node_modules\//.test(c.file) && !/\.min\.js$/.test(c.file);
        const code = all.filter(c => CODE.test(c.file) && usable(c));
        const other = all.filter(c => OTHER_LANGUAGES.test(c.file) && usable(c));
        const result: CheckResult = {
            status: 'nothing-changed', findings: [], changed: [], changedFiles: all.map(c => c.file), notReached: 0, notes: [], ms: 0,
        };
        if (code.length || other.length) {
            result.status = 'clear';
            const deadline = options.budgetMs ? t0 + options.budgetMs : Infinity;
            const guard = async () => { await pause(); if (options.cancelled?.()) throw new Superseded(); };
            if (code.length) await this.checkCode(code, base, deadline, guard, result, options);
            if (other.length) await checkOther(this.root, base, other, result, guard);
            if (result.findings.length) result.status = 'broken';
            else if (result.notes.length || result.notReached) result.status = 'unchecked';
        }
        result.ms = Date.now() - t0;
        return result;
    }

    /** Loads the biggest project ahead of the first edit, so that edit is quick too. */
    async warm(): Promise<number> {
        const t0 = Date.now();
        const files = (await listFiles(this.root)).filter(f => /\.[cm]?tsx?$/.test(f) && !f.endsWith('.d.ts'));
        if (files.length < 2) return 0;
        const tops = new Map<string, string[]>();
        for (const f of files) { const top = f.split('/')[0]; tops.set(top, [...(tops.get(top) ?? []), f]); }
        const biggest = [...tops.values()].sort((a, b) => b.length - a.length)[0][0];
        const [p] = await this.open([biggest], new Map(), []);
        await pause();
        importerMap(p.now);
        await pause();
        importerMap(p.base);
        return Date.now() - t0;
    }

    /** Groups the repo's files by the tsconfig that governs them, and refreshes the ones asked for. */
    private async open(wanted: string[], before: Map<string, string | null>, notes: string[]): Promise<Project[]> {
        const files = (await listFiles(this.root)).filter(f => CODE.test(f) && fs.statSync(this.abs(f)).size < MAX_FILE);
        const dirs = new Set((await listFiles(this.root)).filter(f => /(^|\/)(tsconfig|jsconfig)\.json$/.test(f)).map(f => path.dirname(f)));
        const home = (f: string) => {
            for (let d = path.dirname(f); ; d = path.dirname(d)) {
                if (dirs.has(d)) return d;
                if (d === '.') return '';
            }
        };
        const out: Project[] = [];
        for (const dir of new Set(wanted.map(home))) {
            let project = this.projects.get(dir);
            const configFile = ['tsconfig.json', 'jsconfig.json'].map(n => path.join(this.root, dir, n)).find(f => dir && fs.existsSync(f));
            if (!project) {
                project = new Project(path.join(this.root, dir || '.'), configFile ? this.optionsFrom(configFile, notes) : looseOptions);
                this.projects.set(dir, project);
            }
            const mine = files.filter(f => home(f) === dir);
            const allowJs = !configFile || mine.some(f => /\.[cm]?jsx?$/.test(f) && wanted.includes(f));
            const included = mine.filter(f => allowJs || !/\.[cm]?jsx?$/.test(f));
            const old = new Map([...before].filter(([f]) => home(f) === dir).map(([f, t]) => [this.abs(f), t] as const));
            project.update(included.map(this.abs), old);
            out.push(project);
        }
        return out;
    }

    /** A "solution" tsconfig holds no files itself, so borrow the options of the biggest project it points to. */
    private optionsFrom(file: string, notes: string[]): ts.CompilerOptions {
        try {
            const { info, references } = loadConfig(file);
            if (info.files.size || !references.length) return info.options;
            const subs = references.map(r => loadConfig(r).info).sort((a, b) => b.files.size - a.files.size);
            return subs[0].options;
        } catch (e) {
            notes.push(`could not read ${this.rel(file)}: ${(e as Error).message}`);
            return looseOptions;
        }
    }

    private async checkCode(list: Change[], base: string | undefined, deadline: number, guard: () => Promise<void>, result: CheckResult, options: CheckOptions) {
        const before = new Map<string, string | null>();
        await Promise.all(list.map(async c => {
            const text = c.status === 'added' || !base ? undefined : await contentAt(this.root, base, c.file);
            before.set(c.file, text ?? null);
        }));
        const projects = await this.open(list.map(c => c.file), before, result.notes);
        for (const project of projects) {
            await guard();
            const mine = list.filter(c => project.has(this.abs(c.file)) || (before.get(c.file) != null && project.base.getSourceFile(this.abs(c.file))));
            if (mine.length) await this.checkProject(project, mine, base, deadline, guard, result, options);
        }
    }

    private async checkProject(p: Project, list: Change[], base: string | undefined, deadline: number, guard: () => Promise<void>, result: CheckResult, options: CheckOptions) {
        const changedFiles = list.map(c => this.abs(c.file));
        const reshaped: string[] = [];
        const names = new Set<string>();
        for (const f of changedFiles) {
            const [was, is] = [p.shape('base', f), p.shape('now', f)];
            if (was === is) continue;
            reshaped.push(f);
            const [a, b] = [new Set(was.split('\n')), new Set(is.split('\n'))];
            const lines = [...a].filter(l => !b.has(l)).concat([...b].filter(l => !a.has(l)));
            for (const l of lines) for (const w of l.match(/[A-Za-z_$][\w$]{2,}/g) ?? []) names.add(w);
        }
        await guard();
        const importersNow = importerMap(p.now);
        const importersBase = importerMap(p.base);
        result.changed.push(...await this.changedSymbols(p, list, base, importersNow, importersBase));
        await guard();

        // Which files could have been broken? The edited ones, then everything downstream of a changed shape.
        const distance = new Map([...dependants(importersBase, reshaped), ...dependants(importersNow, reshaped)]);
        const score = (f: string) => {
            const text = p.now.getSourceFile(f)?.text ?? '';
            let n = 0;
            for (const name of names) if (text.includes(name)) n++;
            return n * 10 - distance.get(f)!;
        };
        const downstream = [...distance.keys()].filter(f => !changedFiles.includes(f)).map(f => [f, score(f)] as const)
            .sort((a, b) => b[1] - a[1]).map(([f]) => f);
        const globals = reshaped.some(f => { const s = p.now.getSourceFile(f); return s && !ts.isExternalModule(s); });
        const queue = [...changedFiles.filter(f => p.now.getSourceFile(f)), ...(globals ? this.everything(p, changedFiles) : downstream)];
        const edited = new Set(list.map(c => c.file));
        const found = new Map<string, Diag[]>();
        const inspect = (f: string, only?: Set<string>) => {
            const now = p.diagnostics('now', f, only);
            const known = new Set((found.get(f) ?? []).map(d => `${d.code}@${d.start}`));
            // Nothing beyond what the quick pass already proved new: no need to check the old version in full.
            if (!only && now.length === known.size && now.every(d => known.has(`${d.code}@${d.start}`))) return;
            const fresh = now.length ? subtract(now, p.diagnostics('base', f, only), !changedFiles.includes(f)) : [];
            if (fresh.length) found.set(f, fresh); else found.delete(f);
        };
        const report = (into: CheckResult) => {
            const used = new Map<string, number>();
            for (const d of [...found.values()].flat()) {
                const f = this.finding(p, d, into.changed, edited);
                // The same line can appear twice in a file; each place needs its own id.
                const n = used.get(f.id) ?? 0;
                used.set(f.id, n + 1);
                if (n) f.id = createHash('sha256').update(`${f.id}#${n}`).digest('hex').slice(0, 10);
                into.findings.push(f);
            }
        };
        for (let i = 0; i < queue.length; i++) {
            const own = i < changedFiles.length;
            if (!own && !globals && score(queue[i]) < 0) break;
            inspect(queue[i], own ? undefined : names);
            if (i % 10 === 9) await guard();
        }
        const rest = queue.slice(changedFiles.filter(f => p.now.getSourceFile(f)).length);
        if (options.quick) { result.notReached += rest.length; report(result); return; }
        if (options.onQuick && rest.length) {
            const partial: CheckResult = { ...result, findings: [...result.findings], notes: [...result.notes], notReached: rest.length };
            report(partial);
            partial.status = partial.findings.length ? 'broken' : 'unchecked';
            options.onQuick(partial);
        }
        for (let i = 0; i < rest.length; i++) {
            if (Date.now() > deadline) { result.notReached += rest.length - i; break; }
            inspect(rest[i]);
            await guard();
        }
        report(result);
    }

    private everything(p: Project, except: string[]): string[] {
        return p.now.getSourceFiles().map(s => s.fileName).filter(f => p.has(f) && !except.includes(f));
    }

    private async changedSymbols(p: Project, list: Change[], base: string | undefined, now: Map<string, Set<string>>, old: Map<string, Set<string>>): Promise<ChangedSymbol[]> {
        const out: ChangedSymbol[] = [];
        for (const c of list) {
            const file = this.abs(c.file);
            const source = p.now.getSourceFile(file);
            const was = p.base.getSourceFile(file);
            const oldByName = new Map<string, Named>();
            for (const d of was ? declarations(was) : []) if (!oldByName.has(path_(d))) oldByName.set(path_(d), d);
            const seen = new Set<string>();
            if (source) {
                const ranges = c.status === 'added' ? 'all' : await changedLines(this.root, base, c.file);
                for (const d of declarations(source)) {
                    const id = path_(d);
                    seen.add(id);
                    if (c.status === 'added' || !touches(source, d, ranges)) continue;
                    const o = oldByName.get(id);
                    const [sig, oldSig] = [signature(p.now.getTypeChecker(), d), o && signature(p.base.getTypeChecker(), o)];
                    const uses = findUses(p.now, d, reach(now, file), this.rel);
                    out.push({
                        ...at(source, d), file: c.file, name: d.name.text, kind: kindOf(d), callers: outside(uses, c.file, source, d),
                        ...(oldSig && oldSig !== sig ? { before: oldSig, after: sig } : {}),
                    });
                }
            }
            for (const [id, d] of oldByName) {
                if (seen.has(id) || !was) continue;
                const uses = findUses(p.base, d, reach(old, file), this.rel);
                out.push({ ...at(was, d), file: c.file, name: d.name.text, kind: kindOf(d), removed: true, callers: outside(uses, c.file, was, d) });
            }
        }
        // An outer function also "contains" an edit to an inner one; keep both only if both are used elsewhere.
        return out.filter(s => s.callers.length || s.before || s.removed);
    }

    private finding(p: Project, d: Diag, changed: ChangedSymbol[], edited: Set<string>): Finding {
        const source = p.now.getSourceFile(d.file)!;
        const [s, e] = [source.getLineAndCharacterOfPosition(d.start), source.getLineAndCharacterOfPosition(d.start + d.length)];
        const file = this.rel(d.file);
        const lines = source.text.split('\n').slice(s.line, Math.max(s.line, Math.min(e.line, s.line + 3)) + 1).join('\n');
        const near = (c: ChangedSymbol) => new RegExp(`(?<![\\w$])${c.name.replace(/\$/g, '\\$')}(?![\\w$])`).test(lines + d.message);
        const suspects = changed.filter(c => (c.before || c.removed) && !(c.file === file && c.line === s.line + 1));
        const cause = suspects.find(c => near(c) && c.callers.some(u => u.file === file)) ?? suspects.find(near)
            ?? suspects.find(c => c.callers.some(u => u.file === file));
        return {
            id: createHash('sha256').update(`${file}\0${d.code}\0${d.message}\0${lines.trim()}`).digest('hex').slice(0, 10),
            kind: 'break', severity: 'high', file, line: s.line + 1, col: s.character + 1, endLine: e.line + 1, endCol: e.character + 1,
            code: `TS${d.code}`, message: d.message.length > 300 ? `${d.message.slice(0, 297)}...` : d.message,
            ...(cause && !(edited.has(file) && cause.file === file && !near(cause))
                ? { cause: { file: cause.file, line: cause.line, col: cause.col, symbol: cause.name, before: cause.before, after: cause.after } } : {}),
        };
    }

    /** Functions in a file with their caller counts, for the labels shown above them. */
    async outline(file: string): Promise<{ name: string; line: number; callers: number; tests: number; files: number }[]> {
        if (!CODE.test(file)) return [];
        const [p] = await this.open([file], new Map(), []);
        const source = p.now.getSourceFile(this.abs(file));
        if (!source) return [];
        const importers = importerMap(p.now);
        const near = reach(importers, this.abs(file));
        return declarations(source).filter(d => kindOf(d) !== 'value').map(d => {
            const uses = findUses(p.now, d, near, this.rel);
            const real = uses.filter(u => !u.test);
            return {
                name: d.name.text, line: at(source, d).line, callers: real.length, tests: uses.length - real.length,
                files: new Set(real.map(u => u.file)).size,
            };
        });
    }

    /** Who uses `name`, and who uses them, up to `depth` steps away. */
    async callers(name: string, file?: string, depth = 1): Promise<{ file: string; line: number; name: string; callers: (Caller & { depth: number })[] }[]> {
        const all = (await listFiles(this.root)).filter(f => CODE.test(f) && (!file || f === file) && fs.statSync(this.abs(f)).size < MAX_FILE);
        const holders = all.filter(f => fs.readFileSync(this.abs(f), 'utf8').includes(name));
        const out = [];
        for (const p of holders.length ? await this.open(holders, new Map(), []) : []) {
            const importers = importerMap(p.now);
            for (const h of holders.filter(f => p.has(this.abs(f)))) {
                for (const d of declarations(p.now.getSourceFile(this.abs(h))!).filter(d => d.name.text === name)) {
                    const found: (Caller & { depth: number })[] = [];
                    let layer: Named[] = [d];
                    const seen = new Set<Named>(layer);
                    for (let i = 1; i <= depth && layer.length; i++) {
                        const next: Named[] = [];
                        for (const target of layer) {
                            for (const u of findUses(p.now, target, reach(importers, target.getSourceFile().fileName), this.rel)) {
                                found.push({ ...u, depth: i });
                                const owner = declarations(p.now.getSourceFile(this.abs(u.file))!).filter(o => o.name.text === u.inside && holds(o, u.line)).pop();
                                if (owner && !seen.has(owner)) { seen.add(owner); next.push(owner); }
                            }
                        }
                        layer = next;
                    }
                    out.push({ ...at(d.getSourceFile(), d), file: h, name, callers: found });
                }
            }
        }
        return out;
    }
}

const reach = (importers: Map<string, Set<string>>, file: string) => [...dependants(importers, [file]).keys()];

/** Class.method rather than just method, so two methods with one name are not confused. */
function path_(d: Named): string {
    const parts = [d.name.text];
    for (let n: ts.Node | undefined = d.parent; n; n = n.parent) {
        const name = (n as { name?: ts.Node }).name;
        if (name && ts.isIdentifier(name) && !ts.isSourceFile(n)) parts.unshift(name.text);
    }
    return parts.join('.');
}

function at(source: ts.SourceFile, d: Named) {
    const p = source.getLineAndCharacterOfPosition(d.name.getStart(source));
    return { line: p.line + 1, col: p.character + 1 };
}

function span(source: ts.SourceFile, d: Named) {
    return { start: source.getLineAndCharacterOfPosition(d.getStart(source)).line + 1, end: source.getLineAndCharacterOfPosition(d.end).line + 1 };
}

const holds = (d: Named, line: number) => { const s = span(d.getSourceFile(), d); return s.start <= line && line <= s.end; };

function touches(source: ts.SourceFile, d: Named, ranges: LineRange[] | 'all'): boolean {
    if (ranges === 'all') return true;
    const s = span(source, d);
    return ranges.some(r => r.start <= s.end && r.end >= s.start);
}

/** Leaves out recursion: a function calling itself is not somewhere else that can break. */
function outside(uses: Caller[], file: string, source: ts.SourceFile, d: Named): Caller[] {
    const s = span(source, d);
    return uses.filter(u => u.file !== file || u.line < s.start || u.line > s.end);
}

/**
 * Problems that exist now but not before. In a file nobody edited, the same error on the same code is the same problem.
 * In an edited file lines move, so match on the words of the message: TypeScript does not always print a type's parts in the same order.
 */
function subtract(now: Diag[], base: Diag[], untouched: boolean): Diag[] {
    const key = (d: Diag) => untouched ? `${d.code}@${d.start}` : `${d.code} ${(d.message.match(/[\w$]+/g) ?? []).sort().join(' ')}`;
    const left = new Map<string, number>();
    for (const d of base) left.set(key(d), (left.get(key(d)) ?? 0) + 1);
    return now.filter(d => {
        const n = left.get(key(d)) ?? 0;
        if (n) left.set(key(d), n - 1);
        return !n;
    });
}
