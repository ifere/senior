import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { type CheckOptions, Engine, Superseded } from './check.js';
import { buildStamp, home, socketFor } from './paths.js';

const IDLE_MS = 15 * 60_000;
/** Each one can hold half a gigabyte, and people keep many worktrees. */
const MAX_SERVERS = Number(process.env.SENIOR_MAX_SERVERS) || 4;
const MAX_REQUEST = 1_000_000;

export interface Request { id: number; method: string; params?: Record<string, unknown> }

/** One background process per repo, so the parsed code stays in memory between saves. */
export async function serve(root: string): Promise<void> {
    const engine = new Engine(root);
    const socket = socketFor(root);
    let idle: NodeJS.Timeout;
    const rest = () => {
        clearTimeout(idle);
        // The socket's timestamp records when it was last used.
        if (process.platform !== 'win32') try { fs.utimesSync(socket, new Date(), new Date()); } catch { /* not listening yet */ }
        idle = setTimeout(() => stop(), IDLE_MS);
    };
    let newest = 0;
    let queue: Promise<unknown> = Promise.resolve();
    /** TypeScript's state is shared, so requests take turns. */
    const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
        const run = queue.then(job, job);
        queue = run.catch(() => {});
        return run;
    };
    /** The editor's checks step aside for anything newer. Hook and command-line checks always finish. */
    const check = (options: CheckOptions, yields: boolean) => {
        const mine = ++newest;
        return inTurn(() => engine.check({ ...options, cancelled: () => yields && mine !== newest }));
    };

    const handle = async (r: Request, partial: (v: unknown) => void): Promise<unknown> => {
        const p = (r.params ?? {}) as Record<string, any>;
        switch (r.method) {
            case 'ping': return { build: buildStamp(), pid: process.pid, mb: Math.round(process.memoryUsage().rss / 1e6) };
            case 'check': return check({ base: p.base, quick: p.quick, budgetMs: p.budgetMs, onQuick: p.stream ? partial : undefined }, !!p.yields);
            case 'warm': return inTurn(() => engine.warm());
            case 'outline': return inTurn(() => engine.outline(String(p.file)));
            case 'callers': return inTurn(() => engine.callers(String(p.name), p.file, Math.min(Number(p.depth) || 1, 4)));
            case 'stop': setTimeout(() => stop(), 20); return true;
            default: throw new Error(`unknown method ${r.method}`);
        }
    };

    const server = net.createServer(c => {
        rest();
        let buffer = '';
        c.setEncoding('utf8');
        c.on('error', () => {});
        c.on('data', (chunk: string) => {
            buffer += chunk;
            if (buffer.length > MAX_REQUEST) return void c.destroy();
            for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
                const line = buffer.slice(0, i);
                buffer = buffer.slice(i + 1);
                if (line.trim()) void answer(line);
            }
        });
        const say = (m: unknown) => { if (!c.destroyed) c.write(JSON.stringify(m) + '\n'); };
        const answer = async (line: string) => {
            let id = 0;
            try {
                const request = JSON.parse(line) as Request;
                id = request.id;
                say({ id, result: await handle(request, v => say({ id, partial: v })) });
            } catch (e) {
                say({ id, error: (e as Error).message, superseded: e instanceof Superseded });
            }
            rest();
        };
    });
    const stop = () => { server.close(); if (process.platform !== 'win32') fs.rmSync(socket, { force: true }); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
    if (process.platform !== 'win32') fs.chmodSync(socket, 0o600);
    rest();
    setInterval(() => { if (!fs.existsSync(root)) stop(); }, 30_000).unref();
    makeRoom(socket);
}

/** Closes the least recently used servers beyond the limit. */
function makeRoom(own: string): void {
    if (process.platform === 'win32') return;
    const others = fs.readdirSync(home()).filter(f => f.endsWith('.sock')).map(f => path.join(home(), f)).filter(f => f !== own)
        .flatMap(f => { try { return [{ f, at: fs.statSync(f).mtimeMs }]; } catch { return []; } }).sort((a, b) => b.at - a.at);
    for (const { f } of others.slice(MAX_SERVERS - 1)) {
        const c = net.connect(f, () => c.end(JSON.stringify({ id: 1, method: 'stop' }) + '\n'));
        // Nobody is listening: it is left over from a crash.
        c.on('error', () => fs.rmSync(f, { force: true }));
        c.resume();
    }
}
