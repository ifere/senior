// Breaks a repo in random ways and compares Senior's answer with a from-scratch compile of everything.
// Usage: node eval/mutate.mjs <a disposable copy of a repo> [how many] [seed]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const root = fs.realpathSync(process.argv[2]);
const many = Number(process.argv[3] ?? 30);
let seed = Number(process.argv[4] ?? 7);
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = a => a[Math.floor(random() * a.length)];
const senior = process.env.SENIOR_BIN ?? path.join(import.meta.dirname, '../../plugin/dist/senior.mjs');

const config = ts.parseJsonConfigFileContent(ts.readConfigFile(root + '/tsconfig.json', ts.sys.readFile).config, ts.sys, root);
const options = { ...config.options, noEmit: true, noErrorTruncation: true, noUnusedLocals: false, noUnusedParameters: false };
const sources = new Map();
const host = ts.createCompilerHost(options, true);
const read = host.getSourceFile.bind(host);
host.getSourceFile = (f, ...rest) => {
    if (!f.includes('/node_modules/')) return read(f, ...rest);
    if (!sources.has(f)) sources.set(f, read(f, ...rest));
    return sources.get(f);
};
const key = (file, line, code) => `${path.relative(root, file)}:${line}:${code}`;
function truth() {
    const p = ts.createProgram(config.fileNames, options, host);
    return p.getSourceFiles().filter(f => !f.fileName.includes('/node_modules/')).flatMap(f => {
        const syntax = p.getSyntacticDiagnostics(f);
        return (syntax.length ? syntax : p.getSemanticDiagnostics(f)).filter(d => d.category === 1)
            .map(d => ({ k: key(f.fileName, f.getLineAndCharacterOfPosition(d.start).line + 1, d.code), file: f.fileName, at: `${f.fileName}${d.code}@${d.start}`, t: `${f.fileName}${d.code}${(ts.flattenDiagnosticMessageText(d.messageText, ' ').match(/[\w$]+/g) ?? []).sort().join(' ')}` }));
    });
}
const start = truth();
const before = new Set(start.map(d => d.t)), beforeAt = new Set(start.map(d => d.at));
const isNew = (d, edited) => d.file === edited ? !before.has(d.t) : !beforeAt.has(d.at);
console.log(`${config.fileNames.length} files, ${before.size} errors to begin with`);

function candidates() {
    const p = ts.createProgram(config.fileNames, options, host);
    const out = [];
    for (const f of p.getSourceFiles()) {
        if (f.isDeclarationFile || f.fileName.includes('/node_modules/') || /\.test\./.test(f.fileName)) continue;
        const text = f.text, file = f.fileName;
        const edit = (kind, name, from, to, put) => out.push({ kind, name, file, text: text.slice(0, from) + put + text.slice(to) });
        const walk = n => {
            const exported = n.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
            if (ts.isFunctionDeclaration(n) && exported && n.name) {
                edit('rename function', n.name.text, n.name.getStart(), n.name.end, n.name.text + 'X');
                edit('new required argument', n.name.text, n.parameters.pos, n.parameters.pos, n.parameters.length ? 'extraArg: symbol, ' : 'extraArg: symbol');
                if (n.type) edit('different return type', n.name.text, n.type.getStart(), n.type.end, 'symbol');
            }
            if (ts.isInterfaceDeclaration(n) && exported) {
                for (const m of n.members) if (ts.isPropertySignature(m) && m.type) {
                    edit('removed property', `${n.name.text}.${m.name.getText()}`, m.getStart(), m.end, '');
                    edit('different property type', `${n.name.text}.${m.name.getText()}`, m.type.getStart(), m.type.end, 'symbol');
                    if (m.questionToken) edit('property now required', `${n.name.text}.${m.name.getText()}`, m.questionToken.pos, m.questionToken.end, '');
                }
            }
            ts.forEachChild(n, walk);
        };
        walk(f);
    }
    return out;
}
const byKind = Map.groupBy(candidates(), c => c.kind);
const kinds = [...byKind.keys()];
const run = (...args) => {
    const t = Date.now();
    let out;
    try { out = execFileSync('node', [senior, 'check', '--json', ...args], { cwd: root, maxBuffer: 1e9, stdio: ['ignore', 'pipe', 'pipe'] }).toString(); }
    catch (e) { if (e.status !== 1) throw e; out = e.stdout.toString(); }
    return { r: JSON.parse(out), ms: Date.now() - t };
};
const total = { real: 0, quick: 0, full: 0, invented: 0, edits: 0, noticed: 0 };
const times = [];
for (let i = 0; i < many; i++) {
    const m = pick(byKind.get(kinds[i % kinds.length]));
    const original = fs.readFileSync(m.file, 'utf8');
    fs.writeFileSync(m.file, m.text);
    try {
        const real = new Set(truth().filter(d => isNew(d, m.file)).map(d => d.k));
        const q = run('--quick'), f = run();
        const keys = r => new Set(r.findings.map(x => key(path.join(root, x.file), x.line, Number(x.code.slice(2)))));
        const [qk, fk] = [keys(q.r), keys(f.r)];
        const inScope = [...fk].filter(k => config.fileNames.includes(path.join(root, k.split(':')[0])));
        const invented = inScope.filter(k => !real.has(k)), missed = [...real].filter(k => !fk.has(k));
        total.real += real.size; total.quick += [...real].filter(k => qk.has(k)).length; total.full += real.size - missed.length; total.invented += invented.length;
        if (real.size) { total.edits++; if ([...real].some(k => qk.has(k))) total.noticed++; }
        times.push([q.ms, f.ms]);
        console.log(`${m.kind}: ${m.name}  real ${real.size}, quick ${qk.size} in ${q.ms}ms, full ${fk.size} in ${f.ms}ms${missed.length ? `  MISSED ${missed.slice(0, 4)}` : ''}${invented.length ? `  INVENTED ${invented.slice(0, 4)}` : ''}`);
    } finally { fs.writeFileSync(m.file, original); }
}
const mid = i => times.map(t => t[i]).sort((a, b) => a - b)[Math.floor(times.length / 2)];
console.log(JSON.stringify({ ...total, medianQuickMs: mid(0), medianFullMs: mid(1), slowestQuickMs: Math.max(...times.map(t => t[0])) }));
