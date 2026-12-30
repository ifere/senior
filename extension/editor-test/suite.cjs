const assert = require('node:assert');
const path = require('node:path');
const vscode = require('vscode');

const until = async (what, get, ms = 40_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
        const v = await get();
        if (v) return v;
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
};

const say = line => require('node:fs').appendFileSync(process.env.SENIOR_RESULTS, line + '\n');

exports.run = async () => {
    const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const uri = f => vscode.Uri.file(path.join(root, f));
    const ours = f => vscode.languages.getDiagnostics(uri(f)).filter(d => d.source === 'Senior');
    const ext = vscode.extensions.getExtension('senior.senior');
    await ext.activate();

    const doc = await vscode.workspace.openTextDocument(uri('src/price.ts'));
    await vscode.window.showTextDocument(doc);
    const lenses = await until('caller counts', async () => {
        const l = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri, 10);
        const mine = (l ?? []).filter(x => x.command?.command === 'senior.showCallers');
        return mine.length && mine;
    });
    assert.equal(lenses[0].command.title, '1 use in 1 file, no tests');
    assert.equal(ours('src/checkout.ts').length, 0);

    const change = async (from, to) => {
        const e = new vscode.WorkspaceEdit();
        const at = doc.getText().indexOf(from);
        e.replace(doc.uri, new vscode.Range(doc.positionAt(at), doc.positionAt(at + from.length)), to);
        await vscode.workspace.applyEdit(e);
        await doc.save();
    };
    let t = Date.now();
    await change('taxRate: number)', 'taxRate: string)');
    const far = await until('the break in a file that is not open', () => ours('src/checkout.ts')[0]);
    say(`break shown ${Date.now() - t} ms after saving: ${far.message}`);
    assert.equal(far.range.start.line, 1);
    const cause = await until('the mark on the edit', () => ours('src/price.ts').find(d => /breaks 1 place/.test(d.message)));
    assert.equal(cause.relatedInformation.length, 1);

    t = Date.now();
    await change('taxRate: string)', 'taxRate: number)');
    await until('it to clear', () => !ours('src/checkout.ts').length && !ours('src/price.ts').length);
    say(`cleared ${Date.now() - t} ms after fixing`);

    // As if Claude Code or git changed the file on disk.
    require('node:fs').writeFileSync(path.join(root, 'src/price.ts'), 'export function sum(a: number, b: number) { return a + b; }\n');
    await until('a change made outside the editor', () => ours('src/checkout.ts').length);
    await vscode.commands.executeCommand('senior.showPanel');
    await until('the detail panel', () => vscode.window.tabGroups.all.flatMap(g => g.tabs).some(x => x.label === 'Senior'));
    await vscode.commands.executeCommand('senior.ignore', String(ours('src/checkout.ts')[0].code));
    await until('ignore', () => !ours('src/checkout.ts').length);
    say(`all passed in ${vscode.env.appName} ${vscode.version}`);
};
