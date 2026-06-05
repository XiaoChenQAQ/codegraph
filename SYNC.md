# SYNC.md — operating this fork

This is a fork of [`colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) extended
with the Dragon-framework extraction layer for the search-domain pipeline. It is consumed as a
git submodule of `neo-optimizer` (see that repo's `.gitmodules`).

## Branches

| Branch                  | Purpose                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `main`                  | Mirror of upstream `colbymchenry/codegraph@master`. Do NOT commit Dragon code here.    |
| `feat/dragon-extension` | Active development branch. `main` + the Dragon layer (types, db, dragon/, mcp tweaks). |

`neo-optimizer`'s submodule is pinned to a SHA on `feat/dragon-extension`.

## Remotes (set on every dev machine)

```
origin    git@git.corp.kuaishou.com:se/arch/neo-code-graph.git   # corp gitlab, the canonical mirror
github    https://github.com/XiaoChenQAQ/codegraph.git           # personal fork, for upstream PR / external backup
upstream  https://github.com/colbymchenry/codegraph.git          # upstream codegraph
```

Bootstrap on a fresh machine:

```sh
git remote add origin   git@git.corp.kuaishou.com:se/arch/neo-code-graph.git
git remote add github   https://github.com/XiaoChenQAQ/codegraph.git
git remote add upstream https://github.com/colbymchenry/codegraph.git
git fetch --all
```

Corp physical machines cannot reach `github.com` — `origin` (gitlab) is the only one they need.
`github` / `upstream` only matter on dev machines with internet.

## Daily workflow — change Dragon code

```sh
# 1. inside the submodule
cd third_party/codegraph
git checkout feat/dragon-extension
# edit src/dragon/*, src/mcp/*, etc.
npm run build                         # tsc + copy-assets + chmod
git add … && git commit -m "feat(dragon): …"

# 2. push to corp gitlab (the one that matters for clone-with-submodule)
git push origin feat/dragon-extension

# 3. (optional, only on a machine with internet) mirror to github
git push github feat/dragon-extension

# 4. bump the pointer in neo-optimizer
cd ../..
git add third_party/codegraph
git commit -m "deps: bump codegraph (<short message>)"
git push origin <your-branch>
```

## Sync from upstream codegraph

Do this on a machine with internet access (corp gitlab can't reach github):

```sh
cd third_party/codegraph
git fetch upstream
git checkout main
git merge --ff-only upstream/master    # main should be a strict mirror, never diverge
git push origin main
git push github main

# rebase Dragon work on the new upstream
git checkout feat/dragon-extension
git rebase main
# …resolve conflicts in src/types.ts / src/mcp/tools.ts (most likely spots)…
npm install                            # in case package.json changed upstream
npm run build
# run the smoke test from neo-optimizer/CLAUDE.md to verify Dragon still works

git push --force-with-lease origin feat/dragon-extension
git push --force-with-lease github feat/dragon-extension

# bump pointer in neo-opt
cd ../..
git add third_party/codegraph
git commit -m "deps: rebase codegraph onto upstream <upstream sha>"
```

Why `--force-with-lease`: a rebase rewrites SHAs. Plain `--force` would clobber any concurrent
push; `--force-with-lease` only succeeds if the remote tip matches what we last fetched.

## Conflict hotspots when rebasing

Most rebases will replay cleanly. The two files most likely to conflict with upstream changes:

- `src/types.ts` — every NodeKind / EdgeKind addition upstream collides with our 8 + 11 additions.
  Keep both sets; the Dragon kinds always go at the end of each list.
- `src/mcp/tools.ts` — upstream tweaks to `handleSearch` / `handleExplore` / `handleNode` /
  `renderNodeSection` collide with our biz post-filter and Dragon block injection. The Dragon
  hooks are intentionally small (`resolveBizFilter` + one `dragonBlockFor()` call); re-apply by
  hand if `git rebase`'s 3-way merge doesn't get it.
- `src/mcp/server-instructions.ts` — we add one "Dragon pipelines" section. Just re-insert it
  above "Anti-patterns" if upstream rewrote nearby prose.
- `src/db/migrations.ts` — if upstream bumps `CURRENT_SCHEMA_VERSION` past 5, our v5 migration
  needs to be renumbered AND the upstream's new vN migration runs before/after ours appropriately
  (read the file carefully).

`src/dragon/*` and `src/dragon/mcp-helpers.ts` are Dragon-only, never conflict.

## What's NOT tracked (by .gitignore)

- `node_modules/` — `npm install` after clone.
- `dist/` — `npm run build` after install. `neo-optimizer/.mcp.json` points at `dist/bin/codegraph.js`,
  so the MCP server won't start until you've built.
- `.codegraph/` — per-project SQLite index. Built by `codegraph index <path>` then `codegraph index-dragon`.

## Smoke test after any change

From `neo-optimizer/`:

```sh
node /tmp/smoke-phase5.mjs               # if you've kept the harness around
# or just exercise the MCP layer in your editor / agent and check that
# codegraph_node on a Dragon symbol still renders the "### Dragon" block
```

## Origin of this fork's name on gitlab

The gitlab project is named `neo-code-graph` (not `codegraph`) because the namespace
`se/arch/` already had naming conventions; the repo content is upstream codegraph.
The submodule's local directory is still `third_party/codegraph/` — what gitlab calls it
is invisible to `import` statements and dist paths.
