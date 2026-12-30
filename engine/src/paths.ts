import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


/** The folder holding the bundled program, its TypeScript library files and grammars. */
export const assets = () => process.env.SENIOR_ASSETS ?? path.dirname(fileURLToPath(import.meta.url));

/** Stamp of this build, so an updated client never talks to an outdated server. */
export const buildStamp = () => { try { return fs.readFileSync(path.join(assets(), 'BUILD'), 'utf8'); } catch { return 'dev'; } };

/** Private to this user: anyone who could reach the socket could read your code. */
export function home(): string {
    const dir = process.env.SENIOR_HOME ?? path.join(os.homedir(), '.senior');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
}

export function socketFor(root: string): string {
    const id = createHash('sha256').update(`${root}\0${buildStamp()}`).digest('hex').slice(0, 16);
    return process.platform === 'win32' ? `\\\\.\\pipe\\senior-${id}` : path.join(home(), `${id}.sock`);
}
