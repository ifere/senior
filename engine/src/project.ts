import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const CODE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const JS = /\.[cm]?jsx?$/;
/** In plain JavaScript only report problems that are certain without type annotations. */
const JS_CODES = new Set([2304, 2305, 2307, 2552, 2614, 2724]);

const norm = (f: string) => f.split(path.sep).join('/');

export interface Diag { file: string; code: number; message: string; start: number; length: number }

interface CachedFile { stamp: string; text: string; source?: ts.SourceFile }

/**
 * One tsconfig, seen twice: as it is on disk now, and as it was at the comparison commit.
 * Unchanged files are parsed once and shared between both, which is what makes this quick.
 */
export class Project {
    private options: ts.CompilerOptions;
    private roots = new Set<string>();
    private disk = new Map<string, CachedFile>();
    private old = new Map<string, { text: string; source?: ts.SourceFile }>();
    private nowProgram?: ts.Program;
    private baseProgram?: ts.Program;
    private added = new Set<string>();
    private nowKey = '';
    private fresh = new Set<string>();

    constructor(readonly dir: string, options: ts.CompilerOptions) {
        this.options = {
            ...options, noEmit: false, declaration: true, emitDeclarationOnly: false, composite: false, incremental: false,
            tsBuildInfoFile: undefined, outFile: undefined, outDir: undefined, declarationDir: undefined, rootDir: undefined,
            noErrorTruncation: true, skipLibCheck: true, allowJs: true, checkJs: true, noUnusedLocals: false, noUnusedParameters: false,
            isolatedDeclarations: false, sourceMap: false, declarationMap: false, inlineSourceMap: false,
        };
        delete this.options.outFile;
    }

    /**
     * @param files every code file belonging to this project now (absolute)
     * @param before files that differ from the commit: old text, or null if they did not exist
     */
    update(files: string[], before: Map<string, string | null>): void {
        this.fresh.clear();
        this.roots = new Set(files.map(norm));
        const nowKey = [...this.roots].map(f => f + this.read(f)?.stamp).join('\n');
        if (nowKey !== this.nowKey || !this.nowProgram) {
            this.nowProgram = ts.createProgram({
                rootNames: [...this.roots], options: this.options, host: this.host(false), oldProgram: this.nowProgram,
            });
            this.nowKey = nowKey;
        }
        const old = new Map([...before].map(([f, t]) => [norm(f), t] as const));
        if (!this.baseStillHolds(old)) {
            this.old = new Map([...old].filter(([, t]) => t !== null).map(([f, t]) => [f, { text: t! }]));
            this.added = new Set([...old].filter(([, t]) => t === null).map(([f]) => f));
            this.baseProgram = undefined;
        }
    }

    /** Editing another file does not change what the commit looked like, so keep the parsed copy while its text still matches. */
    private baseStillHolds(old: Map<string, string | null>): boolean {
        if (!this.baseProgram) return false;
        const seen = new Set<string>();
        for (const s of this.baseProgram.getSourceFiles()) {
            const file = s.fileName;
            if (file.includes('/node_modules/') || (s.isDeclarationFile && !this.roots.has(file) && !old.has(file))) continue;
            seen.add(file);
            const text = old.has(file) ? old.get(file) : this.read(file)?.text;
            if (text !== s.text) return false;
        }
        for (const [f, t] of old) if (t !== null && !seen.has(f)) return false;
        for (const f of this.roots) if (!old.has(f) && !seen.has(f)) return false;
        return true;
    }

    get now(): ts.Program { return this.nowProgram!; }

    get base(): ts.Program {
        if (!this.baseProgram) {
            const roots = new Set([...this.roots].filter(f => !this.added.has(f)));
            for (const f of this.old.keys()) roots.add(f);
            this.baseProgram = ts.createProgram({
                rootNames: [...roots], options: this.options, host: this.host(true), oldProgram: this.nowProgram,
            });
        }
        return this.baseProgram;
    }

    has(file: string): boolean { return this.roots.has(norm(file)); }

    /** Problems in a file. With `names`, only the statements that mention one of them are checked, which is far quicker. */
    diagnostics(which: 'now' | 'base', file: string, names?: Set<string>): Diag[] {
        const program = which === 'now' ? this.now : this.base;
        const source = program.getSourceFile(norm(file));
        if (!source) return [];
        const syntax = program.getSyntacticDiagnostics(source);
        let all: readonly ts.Diagnostic[] = syntax;
        if (!syntax.length && names) {
            const nodes = statementsNaming(source, names);
            type Partial = (s: ts.SourceFile, c: undefined, nodes: ts.Node[]) => readonly ts.Diagnostic[];
            all = nodes.length ? (program.getSemanticDiagnostics as unknown as Partial)(source, undefined, nodes) : [];
        } else if (!syntax.length) all = program.getSemanticDiagnostics(source);
        return all
            .filter(d => d.category === ts.DiagnosticCategory.Error && d.start !== undefined)
            .filter(d => syntax.length > 0 || !JS.test(file) || JS_CODES.has(d.code))
            .map(d => ({
                file: norm(file), code: d.code, start: d.start!, length: d.length ?? 1,
                message: ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n').slice(0, 3).join(' ').replace(/\s+/g, ' '),
            }));
    }

    /** What the rest of the code can see of this file: its generated type declaration. */
    shape(which: 'now' | 'base', file: string): string {
        const program = which === 'now' ? this.now : this.base;
        const source = program.getSourceFile(norm(file));
        if (!source) return '';
        if (source.isDeclarationFile) return source.text;
        let out = '';
        type Emit = (s: ts.SourceFile, w: ts.WriteFileCallback, c: undefined, dts: boolean, t: undefined, force: boolean) => void;
        (program.emit as unknown as Emit)(source, (_name, text) => { out = text; }, undefined, true, undefined, true);
        return out;
    }

    private read(file: string): CachedFile | undefined {
        const seen = this.disk.get(file);
        // Installed packages rarely change under us, so they are read once per server.
        if (seen && (this.fresh.has(file) || file.includes('/node_modules/'))) return seen;
        let stat: fs.Stats;
        try { stat = fs.statSync(file); } catch { this.disk.delete(file); return undefined; }
        const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        this.fresh.add(file);
        if (seen?.stamp === stamp) return seen;
        const text = ts.sys.readFile(file);
        if (text === undefined) return undefined;
        const entry = { stamp, text };
        this.disk.set(file, entry);
        return entry;
    }

    private host(before: boolean): ts.CompilerHost {
        const host = ts.createCompilerHost(this.options, true);
        const cache = ts.createModuleResolutionCache(this.dir, f => f, this.options);
        host.getCurrentDirectory = () => this.dir;
        host.getModuleResolutionCache = () => cache;
        host.fileExists = f => before && this.old.has(f) ? true : before && this.added.has(f) ? false : ts.sys.fileExists(f);
        host.readFile = f => (before ? this.old.get(f)?.text : undefined) ?? ts.sys.readFile(f);
        host.writeFile = () => {};
        host.getSourceFile = (f, language) => {
            if (before && this.added.has(f)) return undefined;
            const entry = (before ? this.old.get(f) : undefined) ?? this.read(f);
            if (!entry) return undefined;
            return entry.source ??= ts.createSourceFile(f, entry.text, language, true);
        };
        return host;
    }
}

function statementsNaming(source: ts.SourceFile, names: Set<string>): ts.Node[] {
    const out = new Set<ts.Node>();
    const walk = (n: ts.Node, statement?: ts.Node) => {
        if (ts.isStatement(n) && !ts.isBlock(n)) statement = n;
        if (ts.isIdentifier(n) && names.has(n.text) && statement) out.add(statement);
        ts.forEachChild(n, c => walk(c, statement));
    };
    walk(source);
    return [...out];
}

export interface ConfigInfo { dir: string; options: ts.CompilerOptions; files: Set<string> }

export function loadConfig(file: string): { info: ConfigInfo; references: string[] } {
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(file, ts.sys.readFile).config ?? {}, ts.sys, path.dirname(file), undefined, file);
    return {
        info: { dir: path.dirname(file), options: parsed.options, files: new Set(parsed.fileNames.map(norm)) },
        references: (parsed.projectReferences ?? []).map(r => ts.resolveProjectReferencePath(r)).filter(f => fs.existsSync(f)),
    };
}

export const looseOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve, esModuleInterop: true, resolveJsonModule: true, strict: false, noImplicitAny: false,
};
