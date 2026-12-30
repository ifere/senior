import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Language, type Node, Parser } from 'web-tree-sitter';
import { type Change, changedLines, contentAt, listFiles } from './git.js';
import { assets } from './paths.js';
import { isTest } from './refs.js';
import type { Caller, CheckResult } from './types.js';

export const OTHER_LANGUAGES = /\.(py|go|rs)$/;
const GRAMMAR: Record<string, string> = { '.py': 'python', '.go': 'go', '.rs': 'rust' };
const DEFINES = new Set([
    'function_definition', 'class_definition', 'function_declaration', 'method_declaration', 'type_spec',
    'function_item', 'struct_item', 'enum_item', 'trait_item',
]);
const NAMES = new Set(['identifier', 'field_identifier', 'type_identifier']);

interface Def { name: string; line: number; col: number; end: number; head: string; top: boolean }

const parsers = new Map<string, Promise<Parser>>();
let ready: Promise<void> | undefined;
function parserFor(ext: string): Promise<Parser> {
    let p = parsers.get(ext);
    if (!p) {
        p = (async () => {
            await (ready ??= Parser.init({ locateFile: () => path.join(assets(), 'web-tree-sitter.wasm') }));
            const parser = new Parser();
            parser.setLanguage(await Language.load(path.join(assets(), `tree-sitter-${GRAMMAR[ext]}.wasm`)));
            return parser;
        })();
        parsers.set(ext, p);
    }
    return p;
}

async function parse<T>(file: string, text: string, use: (root: Node) => T): Promise<T> {
    const tree = (await parserFor(path.extname(file))).parse(text)!;
    try { return use(tree.rootNode); } finally { tree.delete(); }
}

function defs(root: Node): Def[] {
    const out: Def[] = [];
    const walk = (n: Node, depth: number) => {
        if (DEFINES.has(n.type)) {
            const name = n.childForFieldName('name');
            const body = n.childForFieldName('body');
            if (name) {
                out.push({
                    name: name.text, line: name.startPosition.row + 1, col: name.startPosition.column + 1, end: n.endPosition.row + 1, top: depth === 0,
                    head: n.text.slice(0, body ? body.startIndex - n.startIndex : 200).replace(/\s+/g, ' ').trim(),
                });
            }
            depth++;
        }
        for (const c of n.namedChildren) if (c) walk(c, depth);
    };
    walk(root, 0);
    return out;
}

/**
 * Python, Go and Rust. There is no type checker here: uses are matched by name, so callers are a guide.
 * The one thing reported as broken is an import of a name that no longer exists.
 */
export async function checkOther(root: string, base: string | undefined, list: Change[], result: CheckResult, guard: () => Promise<void>): Promise<void> {
    const files = (await listFiles(root)).filter(f => OTHER_LANGUAGES.test(f) && fs.statSync(path.join(root, f)).size < 1_000_000);
    const texts = new Map<string, string>();
    const read = (f: string) => texts.get(f) ?? texts.set(f, fs.readFileSync(path.join(root, f), 'utf8')).get(f)!;
    const uses = async (name: string, ext: string, own: string, skip?: Def): Promise<Caller[]> => {
        const out: Caller[] = [];
        const word = new RegExp(`(?<!\\w)${name}(?!\\w)`);
        for (const f of files) {
            if (path.extname(f) !== ext || !word.test(read(f))) continue;
            await parse(f, read(f), tree => {
                const owners = defs(tree);
                const lines = read(f).split('\n');
                const walk = (n: Node) => {
                    if (NAMES.has(n.type) && n.text === name && !(n.parent && DEFINES.has(n.parent.type) && n.parent.childForFieldName('name')?.id === n.id)) {
                        const line = n.startPosition.row + 1;
                        if (f === own && skip && line >= skip.line && line <= skip.end) return;
                        const inside = owners.filter(o => o.line <= line && line <= o.end).pop()?.name ?? '(top level)';
                        out.push({ file: f, line, col: n.startPosition.column + 1, inside, test: isTest(f), text: lines[line - 1].trim().slice(0, 200) });
                    }
                    for (const c of n.namedChildren) if (c) walk(c);
                };
                walk(tree);
            });
        }
        return out;
    };
    for (const c of list) {
        await guard();
        const ext = path.extname(c.file);
        const now = c.status === 'deleted' ? [] : await parse(c.file, read(c.file), defs);
        const oldText = c.status === 'added' || !base ? undefined : await contentAt(root, base, c.file);
        const was = oldText === undefined ? [] : await parse(c.file, oldText, defs);
        const ranges = c.status === 'modified' ? await changedLines(root, base, c.file) : [];
        for (const d of now) {
            if (ranges === 'all' || !ranges.some(r => r.start <= d.end && r.end >= d.line)) continue;
            const o = was.find(w => w.name === d.name);
            const callers = await uses(d.name, ext, c.file, d);
            if (callers.length) {
                result.changed.push({ file: c.file, line: d.line, col: d.col, name: d.name, kind: 'function', callers, ...(o && o.head !== d.head ? { before: o.head, after: d.head } : {}) });
            }
        }
        for (const d of was.filter(w => w.top && !now.some(n => n.name === w.name))) {
            const callers = await uses(d.name, ext, c.file);
            result.changed.push({ file: c.file, line: d.line, col: d.col, name: d.name, kind: 'function', removed: true, callers });
            if (ext !== '.py' || new RegExp(`^(\\w+\\s*=|(from|import)\\s.*)\\b${d.name}\\b`, 'm').test(c.status === 'deleted' ? '' : read(c.file))) continue;
            const module = path.basename(c.file, '.py') === '__init__' ? path.basename(path.dirname(c.file)) : path.basename(c.file, '.py');
            for (const u of callers) {
                if (!new RegExp(`from\\s+[\\w.]*\\b${module}\\s+import\\b`).test(u.text)) continue;
                const message = `"${d.name}" is imported here but no longer exists in ${c.file}`;
                result.findings.push({
                    id: createHash('sha256').update(`${u.file}\0py\0${message}`).digest('hex').slice(0, 10), kind: 'break', severity: 'high',
                    file: u.file, line: u.line, col: u.col, endLine: u.line, endCol: u.col + d.name.length, code: 'missing-import', message,
                    cause: { file: c.file, line: d.line, col: d.col, symbol: d.name },
                });
            }
        }
    }
    const langs = [...new Set(list.map(c => GRAMMAR[path.extname(c.file)]))].join(', ');
    result.notes.push(`${langs}: callers are matched by name and types are not checked`);
}
