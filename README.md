# Senior

> Save a file. See what you just broke, in files you never opened.

Change a function, and Senior finds every place that uses it and tells you which ones no longer work. It runs in Claude Code and in VS Code or Cursor, and both share one checker.

```
$ senior check
2 places broken:
- src/invoice.ts:2 Argument of type 'number' is not assignable to parameter of type '{ taxRate: number; }'. (from total in src/price.ts:3)
- src/checkout.ts:2 Argument of type 'number' is not assignable to parameter of type '{ taxRate: number; }'. (from total in src/price.ts:3)
total (src/price.ts:3) changed shape: 2 uses in 2 files, no tests
```

It compares your working copy with the last commit, so problems that were already there are not reported.

## Install

You need Git and Node 20 or later.

**Claude Code**

```
/plugin install senior --marketplace ifere/senior
```

From a copy on your computer:

```bash
claude plugin marketplace add /path/to/senior
claude plugin install senior@senior
```

Claude is then told about breaks after each edit, and cannot finish a turn without dealing with them or telling you. It also gets two skills: `/senior:impact` (who uses this, is it safe to change) and `/senior:review` (look for real bugs in a change).

**VS Code or Cursor**

```bash
cd engine && npm ci && npm run build
cd ../extension && npm ci && npm run package
code --install-extension senior-1.0.0.vsix      # or: cursor --install-extension ...
```

You get squiggles on the edit and on each place it broke, use counts above functions, a status bar light, and one pop-up when a change breaks another file.

**Command line**

`plugin/bin/senior` works by itself. Run it with no arguments for help. `senior install-hook` makes the current repo check before each push.

## What it can and cannot tell you

| Language | Callers | What counts as broken |
|---|---|---|
| TypeScript | Exact, from the compiler | Any new type error |
| JavaScript | Exact where imports are | Missing exports, names and modules |
| Python | Matched by name | Imports of something that no longer exists |
| Go, Rust | Matched by name | Nothing: callers are listed only |

- If something could not be checked, it says so. It never shows that as a pass.
- Each `tsconfig.json` is checked by itself. A break that crosses from one package to another through a published build is not seen.
- A change that keeps the types but alters behaviour is not "broken". Senior lists who uses it. The AI review is for those.

## AI review

`senior review`, or "Review With AI" in the editor. One pass looks for bugs using the change and the code that calls it. A second pass tries to disprove each one, and only the survivors are shown. It uses your Claude Code login.

## Privacy

Checks run on your computer and send nothing. Two features use the network, and only when you ask:

- **AI review** sends your change and the code that uses it to Claude, which can also read other files in the repo. Files that look like secrets (`.env`, keys, credentials) are left out of what Senior sends.
- **`senior similar --download`** fetches a 64 MB model once. After that, searches run locally.

The background process listens on a socket only your user can open, and exits after 15 idle minutes. It holds your code in memory: about 0.5 GB for a 1,000-file repo. At most four run at once; the least recently used one closes first.

## How it works

```
Claude Code hooks ─┐
command line ──────┼─► one background process per repo ─► TypeScript compiler, held in memory
VS Code / Cursor ──┘
```

1. Compare the generated type declarations of each changed file, before and after. If they match, nothing outside can have been broken.
2. If they differ, check just the statements that mention what changed. This gives the quick answer.
3. Then check every file downstream in full, to catch breaks that spread through inferred types.

| Folder | What it is |
|---|---|
| `engine/` | The checker, command line, hooks and AI review |
| `plugin/` | The Claude Code plugin. `dist/` is built from `engine/` and committed, because plugins install without a build step |
| `extension/` | The VS Code and Cursor extension |
| `daemon/` | Optional. The older Rust process behind the spoken conversation (⌘⇧V) |

## Development

```bash
make            # build everything
make test       # engine and extension tests
make test-editor                         # run the extension in a real VS Code
make eval REPO=/path/to/a/disposable/copy   # break a repo at random and compare with a full compile
```

Run `make` and commit `plugin/dist` whenever you change `engine/src`.

### Voice conversation

This part needs the [Cactus SDK](https://cactuscompute.com), its models and SoX. Build it with `CACTUS_LIB_DIR=/path/to/cactus/build make daemon`, then set `senior.daemonPath`, `senior.modelPath`, `senior.asrBinaryPath` and `senior.sttModelPath`. For spoken alerts alone, turn on `senior.voice`, which needs none of this.

## License

MIT
