import ts from 'typescript';
import type { Caller } from './types.js';

export const isTest = (file: string) => /(^|\/)(__tests__|tests?|e2e|spec)\/|\.(test|spec|cy)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rs)$/.test(file);

export type Named = ts.Declaration & { name: ts.Identifier };

const isFn = (n?: ts.Node): boolean => {
    if (!n) return false;
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return true;
    // memo(() => ...), forwardRef(...), useCallback(...), cache(...)
    return ts.isCallExpression(n) && n.arguments.some(a => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
};

export function isNamedDeclaration(n: ts.Node): n is Named {
    const named = (n as { name?: ts.Node }).name;
    if (!named || !ts.isIdentifier(named)) return false;
    if (ts.isVariableDeclaration(n)) return isFn(n.initializer) || topLevel(n);
    return ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)
        || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n);
}

const topLevel = (n: ts.VariableDeclaration) => ts.isSourceFile(n.parent.parent.parent);

export function kindOf(n: ts.Node): string {
    if (ts.isClassDeclaration(n)) return 'class';
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) return 'type';
    if (ts.isVariableDeclaration(n) && !isFn(n.initializer)) return 'value';
    return 'function';
}

export function declarations(source: ts.SourceFile): Named[] {
    const out: Named[] = [];
    const walk = (n: ts.Node) => { if (isNamedDeclaration(n)) out.push(n); ts.forEachChild(n, walk); };
    walk(source);
    return out;
}

export function signature(checker: ts.TypeChecker, d: Named): string {
    if (ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isEnumDeclaration(d)) {
        return d.getText().replace(/^export\s+(default\s+)?/, '').replace(/\s+/g, ' ');
    }
    const type = checker.getTypeAtLocation(d.name);
    const text = checker.typeToString(type, d, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope);
    return `${d.name.text}: ${text}`.replace(/\s+/g, ' ');
}

const unalias = (checker: ts.TypeChecker, s?: ts.Symbol) =>
    s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;

/** Importers of each file, following re-exports naturally because they are imports too. */
const importerCache = new WeakMap<ts.Program, Map<string, Set<string>>>();
export function importerMap(program: ts.Program): Map<string, Set<string>> {
    const known = importerCache.get(program);
    if (known) return known;
    const out = new Map<string, Set<string>>();
    importerCache.set(program, out);
    const checker = program.getTypeChecker();
    for (const source of program.getSourceFiles()) {
        if (source.isDeclarationFile || source.fileName.includes('/node_modules/')) continue;
        const specs = (source as unknown as { imports?: ts.StringLiteralLike[] }).imports ?? [];
        for (const spec of specs) {
            const target = checker.getSymbolAtLocation(spec)?.declarations?.find(ts.isSourceFile)?.fileName;
            if (target) (out.get(target) ?? out.set(target, new Set()).get(target)!).add(source.fileName);
        }
    }
    return out;
}

/** Every file that could notice a change in `files`, nearest first. */
export function dependants(importers: Map<string, Set<string>>, files: string[]): Map<string, number> {
    const seen = new Map(files.map(f => [f, 0]));
    const queue = [...files];
    for (let f = queue.shift(); f; f = queue.shift()) {
        for (const next of importers.get(f) ?? []) {
            if (!seen.has(next)) { seen.set(next, seen.get(f)! + 1); queue.push(next); }
        }
    }
    for (const f of files) seen.delete(f);
    return seen;
}

/** Exact uses of a declaration, resolved by the compiler rather than matched by name. */
export function findUses(program: ts.Program, target: Named, candidates: Iterable<string>, rel: (f: string) => string): Caller[] {
    const checker = program.getTypeChecker();
    const symbol = checker.getSymbolAtLocation(target.name);
    if (!symbol) return [];
    const wanted = new Set(symbol.declarations ?? [target]);
    const hits = (s?: ts.Symbol) => {
        const real = unalias(checker, s);
        return !!real?.declarations?.some(d => wanted.has(d));
    };
    const own = target.getSourceFile();
    const out: Caller[] = [];
    for (const file of new Set([own.fileName, ...candidates])) {
        const source = program.getSourceFile(file);
        if (!source || source.isDeclarationFile) continue;
        const names = new Set([target.name.text]);
        for (const s of source.statements) {
            if (!ts.isImportDeclaration(s) || !s.importClause) continue;
            const clause = s.importClause;
            if (clause.name && hits(checker.getSymbolAtLocation(clause.name))) names.add(clause.name.text);
            const named = clause.namedBindings;
            if (named && ts.isNamedImports(named)) {
                for (const e of named.elements) if (e.propertyName && hits(checker.getSymbolAtLocation(e.name))) names.add(e.name.text);
            }
        }
        if (![...names].some(n => source.text.includes(n))) continue;
        const walk = (n: ts.Node) => {
            if (ts.isIdentifier(n) && names.has(n.text) && !isPlumbing(n)) {
                const at = ts.isShorthandPropertyAssignment(n.parent)
                    ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
                if (hits(at)) out.push(describe(source, n, rel));
            }
            ts.forEachChild(n, walk);
        };
        walk(source);
    }
    return out;
}

/** Import/export lines, the declaration itself and closing JSX tags are not uses. */
function isPlumbing(n: ts.Identifier): boolean {
    const p = n.parent;
    return ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p)
        || ts.isJsxClosingElement(p) || (isNamedDeclaration(p) && p.name === n);
}

function describe(source: ts.SourceFile, n: ts.Node, rel: (f: string) => string): Caller {
    const at = source.getLineAndCharacterOfPosition(n.getStart());
    const file = rel(source.fileName);
    let owner: ts.Node | undefined = n.parent;
    while (owner && !(isNamedDeclaration(owner) && kindOf(owner) !== 'value')) owner = owner.parent;
    return {
        file, line: at.line + 1, col: at.character + 1, test: isTest(file),
        inside: owner ? (owner as Named).name.text : '(top level)',
        text: source.text.split('\n', at.line + 1)[at.line].trim().slice(0, 200),
    };
}
