---
name: impact
description: Find everything that uses a function, class or type, and what a change to it breaks. Use before renaming, removing or changing the arguments, return value or behaviour of code that other files use, when asked "what will this break", "who calls this" or "is this safe to change", and before writing a helper that may already exist.
---

# Impact

`senior` is on your PATH. It uses the TypeScript compiler, so its callers are exact, not text matches.

**Before changing shared code**

- `senior callers <name>` lists every use. Add `--file <path>` if the name is common, and `--depth 2` for the callers of the callers.
- `senior similar "<what it does>"` finds functions that may already do the job. If it asks for its model, tell the user it is a 64 MB download that runs locally, and ask first.

**After changing it**

- `senior check` lists what your uncommitted changes broke. Use `--base <branch>` for a whole branch.
- Exit code 0 means nothing broken, 1 means something is, 2 means it could not check.

**What the answers mean**

- "Broken" comes from the compiler. Treat it as fact.
- "Changed inside" means the types still fit but the behaviour may not. Read the callers it lists and decide whether each still works.
- "Not everything was checked" is not a pass. Say so if you report the result.
- Python, Go and Rust callers are matched by name only. Run that language's own checks too.

If a finding is intended, `senior ignore <id> "<reason>"` silences it. Ask the user before ignoring one.
