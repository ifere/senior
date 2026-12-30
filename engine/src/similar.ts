import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { listFiles } from './git.js';
import { home } from './paths.js';
import { CODE } from './project.js';
import { declarations, isTest, kindOf } from './refs.js';

// minishlab/potion-code-16M (MIT). Pinned to one revision and checked, so a changed upload is refused.
const REVISION = '1b0ff71095656b23306542bbad34a09109673720';
const URL_BASE = `https://huggingface.co/minishlab/potion-code-16M/resolve/${REVISION}/`;
const MODEL_SHA = 'ca6159081a6e96cebe4ad878e5e8437bfccc761e8db16223370149cd2faa6c0b';

const modelDir = () => path.join(home(), 'model');
export const modelReady = () => fs.existsSync(path.join(modelDir(), 'model.safetensors')) && fs.existsSync(path.join(modelDir(), 'tokenizer.json'));

export async function downloadModel(): Promise<void> {
    fs.mkdirSync(modelDir(), { recursive: true });
    for (const name of ['tokenizer.json', 'model.safetensors']) {
        const r = await fetch(URL_BASE + name);
        if (!r.ok) throw new Error(`could not download the model (${r.status})`);
        const body = Buffer.from(await r.arrayBuffer());
        if (name === 'model.safetensors' && createHash('sha256').update(body).digest('hex') !== MODEL_SHA) {
            throw new Error('the downloaded model does not match the expected file, so it was not kept');
        }
        const temp = path.join(modelDir(), `${name}.part`);
        fs.writeFileSync(temp, body);
        fs.renameSync(temp, path.join(modelDir(), name));
    }
}

class Embedder {
    private vocab: Map<string, number>;
    private vectors: Float32Array;
    private weights?: Float32Array | Float64Array;
    private mapping?: Int32Array | BigInt64Array;
    readonly size: number;

    constructor() {
        this.vocab = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(modelDir(), 'tokenizer.json'), 'utf8')).model.vocab));
        const file = fs.readFileSync(path.join(modelDir(), 'model.safetensors'));
        const headerSize = Number(file.readBigUInt64LE(0));
        const header = JSON.parse(file.toString('utf8', 8, 8 + headerSize)) as Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }>;
        const tensor = (name: string): any => {
            const t = header[name];
            if (!t) return undefined;
            const bytes = new Uint8Array(file.subarray(8 + headerSize + t.data_offsets[0], 8 + headerSize + t.data_offsets[1])).buffer;
            const kinds: Record<string, any> = { F32: Float32Array, F64: Float64Array, I32: Int32Array, I64: BigInt64Array };
            if (!kinds[t.dtype]) throw new Error(`unexpected model format ${t.dtype}`);
            return new kinds[t.dtype](bytes);
        };
        this.vectors = tensor('embeddings');
        this.size = header.embeddings.shape[1];
        this.weights = tensor('weights');
        this.mapping = tensor('mapping');
    }

    private tokens(text: string): number[] {
        const out: number[] = [];
        for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? []) {
            for (let at = 0; at < word.length;) {
                let end = word.length;
                let id: number | undefined;
                for (; end > at; end--) if ((id = this.vocab.get((at ? '##' : '') + word.slice(at, end))) !== undefined) break;
                if (id === undefined) break;
                out.push(id);
                at = end;
            }
            if (out.length >= 512) break;
        }
        return out;
    }

    embed(text: string): Float32Array {
        const sum = new Float32Array(this.size);
        for (const t of this.tokens(text)) {
            const row = this.mapping ? Number(this.mapping[t]) : t;
            const w = this.weights ? Number(this.weights[t]) : 1;
            for (let i = 0; i < this.size; i++) sum[i] += this.vectors[row * this.size + i] * w;
        }
        const length = Math.hypot(...sum) || 1;
        return sum.map(v => v / length);
    }
}

export interface Match { file: string; line: number; name: string; score: number; text: string }
interface Item { file: string; line: number; name: string; text: string }

const words = (name: string) => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_$]/g, ' ');

function functionsIn(file: string, text: string): Item[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    return declarations(source).filter(d => kindOf(d) === 'function' || kindOf(d) === 'class').map(d => {
        const holder = ts.isVariableDeclaration(d) ? d.parent.parent : d;
        const comment = (ts.getLeadingCommentRanges(text, holder.getFullStart()) ?? []).map(r => text.slice(r.pos, r.end)).join(' ').replace(/[/*\s]+/g, ' ');
        const body = d.getText(source);
        return { file, line: source.getLineAndCharacterOfPosition(d.name.getStart(source)).line + 1, name: d.name.text, text: `${words(d.name.text)}. ${comment.slice(0, 400)}\n${body.slice(0, 1500)}` };
    }).filter(i => i.text.length > 60);
}

/** Functions that look like they already do what is described. `what` is plain words, or file:function to compare one you have. */
export async function similar(root: string, what: string, limit = 8): Promise<Match[]> {
    const model = new Embedder();
    const files = (await listFiles(root)).filter(f => CODE.test(f) && !isTest(f) && !/\.d\.ts$|\.min\.js$/.test(f) && fs.statSync(path.join(root, f)).size < 1_000_000);
    const cacheFile = path.join(home(), `vectors-${createHash('sha256').update(root).digest('hex').slice(0, 16)}.json`);
    let cache: Record<string, { stamp: string; items: (Omit<Item, 'text'> & { head: string; v: string })[] }> = {};
    try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* first run */ }
    const next: typeof cache = {};
    for (const f of files) {
        const text = fs.readFileSync(path.join(root, f), 'utf8');
        const stamp = createHash('sha256').update(text).digest('hex').slice(0, 16);
        next[f] = cache[f]?.stamp === stamp ? cache[f] : {
            stamp, items: functionsIn(f, text).map(({ text: t, ...i }) => ({
                ...i, head: text.split('\n')[i.line - 1].trim().slice(0, 140), v: Buffer.from(model.embed(t).buffer).toString('base64'),
            })),
        };
    }
    fs.writeFileSync(cacheFile, JSON.stringify(next), { mode: 0o600 });
    const pair = what.match(/^(.+\.[cm]?[jt]sx?):([\w$]+)$/);
    let query = what;
    if (pair) {
        const item = functionsIn(pair[1], fs.readFileSync(path.join(root, pair[1]), 'utf8')).find(i => i.name === pair[2]);
        if (!item) throw new Error(`no function called ${pair[2]} in ${pair[1]}`);
        query = item.text;
    }
    const q = model.embed(query);
    const out: Match[] = [];
    for (const { items } of Object.values(next)) {
        for (const i of items) {
            if (pair && i.file === pair[1] && i.name === pair[2]) continue;
            const v = new Float32Array(new Uint8Array(Buffer.from(i.v, 'base64')).buffer);
            let score = 0;
            for (let k = 0; k < q.length; k++) score += q[k] * v[k];
            out.push({ file: i.file, line: i.line, name: i.name, score, text: i.head });
        }
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
}
