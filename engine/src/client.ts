import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { assets, home, socketFor } from './paths.js';

function connect(socket: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const c = net.connect(socket);
        c.once('connect', () => resolve(c));
        c.once('error', reject);
    });
}

async function open(root: string, start: boolean): Promise<net.Socket> {
    const socket = socketFor(root);
    try { return await connect(socket); } catch (e) {
        if (!start) throw new Error('not running');
        // Refused means the last server died without tidying up.
        if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED') fs.rmSync(socket, { force: true });
    }
    const log = path.join(home(), 'server.log');
    if (fs.existsSync(log) && fs.statSync(log).size > 1_000_000) fs.rmSync(log);
    const out = fs.openSync(log, 'a', 0o600);
    const child = spawn(process.execPath, ['--stack-size=3900', '--max-old-space-size=4096', path.join(assets(), 'senior.mjs'), 'serve', root], {
        detached: true, stdio: ['ignore', out, out], cwd: root,
        // Inside VS Code or Cursor, execPath is the editor itself; this makes it behave as plain Node.
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let failed: Error | undefined;
    child.once('error', e => { failed = e; });
    child.unref();
    fs.closeSync(out);
    for (let i = 0; i < 100; i++) {
        await new Promise(r => setTimeout(r, 50));
        if (failed) throw failed;
        try { return await connect(socket); } catch { /* still starting */ }
    }
    throw new Error(`the background process did not start; see ${log}`);
}

export interface CallOptions { timeoutMs?: number; onPartial?: (v: any) => void; start?: boolean; signal?: AbortSignal }

class Hangup extends Error {}

export async function call<T>(root: string, method: string, params: object = {}, o: CallOptions = {}): Promise<T> {
    try { return await once<T>(root, method, params, o); } catch (e) {
        // It was shutting down (idle, or updated) as we asked. A fresh one will answer.
        if (!(e instanceof Hangup) || o.start === false) throw e;
        await new Promise(r => setTimeout(r, 100));
        return once<T>(root, method, params, o);
    }
}

async function once<T>(root: string, method: string, params: object, o: CallOptions): Promise<T> {
    const c = await open(root, o.start ?? true);
    return new Promise<T>((resolve, reject) => {
        let buffer = '';
        const finish = (f: () => void) => { clearTimeout(timer); c.destroy(); f(); };
        const timer = setTimeout(() => finish(() => reject(new Error('timed out'))), o.timeoutMs ?? 120_000);
        o.signal?.addEventListener('abort', () => finish(() => reject(new Error('cancelled'))));
        c.setEncoding('utf8');
        c.on('error', e => finish(() => reject(e)));
        c.on('close', () => finish(() => reject(new Hangup('the background process stopped'))));
        c.on('data', (chunk: string) => {
            buffer += chunk;
            for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
                const m = JSON.parse(buffer.slice(0, i));
                buffer = buffer.slice(i + 1);
                if ('partial' in m) o.onPartial?.(m.partial);
                else if ('error' in m) finish(() => reject(Object.assign(new Error(m.error), { superseded: m.superseded })));
                else finish(() => resolve(m.result));
            }
        });
        c.write(JSON.stringify({ id: 1, method, params }) + '\n');
    });
}
