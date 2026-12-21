# Wonder Dev — IDE integration

Wonder Dev is a standalone desktop IDE: Eclipse Theia 1.78.0 + Electron, with a custom
extension (`theia-extensions/wonder-dev`) that adds **Wonder Graph** and a sidebar overview,
backed by the Rust project-intelligence engine in `engine/` (`wonder-daemon`).

This document covers the IDE-side architecture, building, packaging and testing.
The engine itself is documented in `engine/README.md`.

## Architecture

```
Electron main ── Theia backend (Node) ── WonderBackendService ── stdio JSON-RPC ── wonder-daemon (Rust)
     │                    │                        │                                │
     │                    │                        │  one RootSession per root       │ scan/watch/graph
     │                    │                        │  restart backoff, idle stop,    │ ignore rules,
     │                    └── RPC /services/wonder-engine ── WonderClientService ───┤ notifications
     └── Wonder Graph widget + Overview sidebar (React, canvas)
```

- **Wire protocol** (`src/common/wonder-protocol.ts`): Content-Length framed JSON-RPC 2.0
  over stdio between backend and daemon; Theia RPC (`WONDER_RPC_PATH`) between frontend and
  backend. `StatusDto.root` carries the canonical (realpath) root so the frontend can match
  notifications even for symlinked workspace paths.
- **Backend** (`src/node/`): `wonder-backend-service.ts` keeps one `RootSession` per
  canonical root — daemon lifecycle, restart backoff (5 consecutive failures), 15 s idle
  stop, 500-entry log ring, notification fan-out. `wonder-daemon-client.ts` spawns
  `wonder-daemon` (resolved from `WONDER_DAEMON_PATH`, bundled `resources/bin/`, or the
  cargo target dir in development). `wonder-update-service.ts` implements release checks,
  download/verification, staging and the restart helper.
- **Frontend** (`src/browser/`): `wonder-contribution.ts` attaches/detaches an engine
  session for **every** workspace root and tracks per-root status for the status bar.
  `wonder-graph-widget.tsx` (main-area canvas graph) and `wonder-sidebar-widget.tsx`
  (overview) each show a root picker when the workspace has multiple roots; panels are
  keyed by the selected root so switching resets engine-bound state. Engine notifications
  are filtered per root — events from one project never touch another project's view.
- Commands resolve their target root from the active editor (the workspace root containing
  it), falling back to the first root: rescan, export snapshot, explain exclusion,
  diagnostics, restart engine. *Reveal in Graph* switches the graph to the file's root.

## Multi-root workspaces

Open a `.code-workspace` file (or use *File → Add Folder to Workspace*). Every directory
root gets its own daemon process and engine session. The graph and overview each have a
root selector; the status bar shows the primary root's freshness plus a `· N projects`
count with a per-root tooltip. Removing a root detaches and stops its engine; adding one
attaches it. Roots are matched by canonical path, so symlinked duplicates collapse to one
session.

## Accounts (multi-account Git/GitHub switcher)

The Accounts panel (sidebar) and the status bar item `GitHub: <account>` keep the commit
identity and the push identity aligned. Stored accounts live in
`~/.config/wonder-dev/accounts.json` and hold only name, git name/email, an optional GitHub
username and the default flag — no tokens. `gh` keeps credentials in its own keyring.

**Switch** defaults to changing this project and the GitHub login:

- writes `user.name`/`user.email` to the repo's `.git/config` (`applyGitLocal`, default
  true); `applyGitGlobal` (default false) also updates `~/.gitconfig`.
- runs `gh auth status --hostname github.com`, then
  `gh auth switch --hostname github.com --user <githubUsername>` when that account is
  signed in (`applyGithubLogin`, default true). If it is not signed in the switch still
  succeeds with a warning, and the panel shows a **Sign in** button that opens a terminal
  running `gh auth login --hostname github.com --git-protocol https --web`.
- optional `applyRepoCredentials` (default false) writes a repo-local
  `credential.https://github.com.helper` reading `gh auth token -u <user>`, so this
  project pushes as the account even if another `gh` login is active (`gh pr` commands
  still use the active `gh` account).
- **Set default** also applies the account (sets default, then switches).

**Status**: `accounts.status` reports the repo's commit name/email, the active `gh` login,
and the account the repo pushes as (repo-local helper when present, else the active `gh`
account). When the stored account matching the commit email is a different GitHub user
than the push account, the status bar item and the panel turn amber
(`Commits as X, pushes as Y`).

Wonder Dev stores no GitHub tokens itself and there is no remote-rewriting option.

## Building

Prereqs: Node.js 24 (the snap `yarn` runs lifecycle scripts under an old Node — invoke
tools directly or use `corepack`), Rust stable, yarn 1.x dependencies installed.

```sh
# 1. Rust engine (from engine/)
cargo build --release            # produces target/release/wonder-daemon

# 2. Extension TypeScript
cd theia-extensions/wonder-dev && yarn build   # or: node ../../node_modules/typescript/lib/tsc.js -b

# 3. Application bundles (backend + frontend)
cd applications/electron
../../node_modules/.bin/theia build --app-target="electron" --mode development
../../node_modules/.bin/electron scripts/theia-electron-main.js \
    --no-sandbox --remote-debugging-port=9333 /path/to/workspace
```

For a production frontend bundle use `theia build --app-target="electron"` without
`--mode development` (slower, minified).

## Packaging (Linux)

```sh
cd applications/electron
../../node_modules/electron-builder/cli.js -c.mac.identity=null --publish never
# artifacts:
#   dist/linux-unpacked/wonder-dev            unpacked build
#   dist/Wonder-Dev-<version>-x86_64.AppImage AppImage
```

`electron-builder.yml` bundles `wonder-daemon` via `extraResources` (`resources/bin/`),
the 90 VS Code-compatible plugins via `app/plugins`, `LICENSE`/`NOTICE.md`, and the
engine license/notices at `resources/licenses/Wonder-Engine-{LICENSE.txt,NOTICE.md}`.
Electron and Chromium licenses ship as `LICENSE.electron.txt` /
`LICENSES.chromium.html`; each bundled VS Code plugin keeps its own LICENSE files.

Run the AppImage on machines without FUSE:

```sh
./Wonder-Dev-*.AppImage --appimage-extract-and-run
```

Verified: the AppImage starts standalone, spawns its bundled daemon (one per workspace
root), and passes the e2e smoke test.

## Application updates

The desktop app checks GitHub Releases for a newer version, offers a one-click **Update**
in a notification and status-bar item, then downloads, verifies, installs and restarts
itself.

- **Version**: keep `version` in the root `package.json`, `applications/electron/package.json`
  and `theia-extensions/wonder-dev/package.json` in sync with `WONDER_APP_VERSION` in
  `src/common/wonder-protocol.ts` (the backend reports it to the daemon as `clientVersion`).
- **Manifest**: `https://github.com/Haider328462/wonder-dev/releases/latest/download/latest.json`
  (override with `WONDER_UPDATE_MANIFEST_URL`, e.g. for local testing). Shape:

  ```json
  {
    "version": "0.3.0",
    "publishedAt": "2026-12-21T19:58:59.674Z",
    "releaseUrl": "https://github.com/Haider328462/wonder-dev/releases/tag/v0.3.0",
    "releaseNotes": "…",
    "assets": {
      "linux-x64": {
        "name": "Wonder-Dev-0.3.0-x86_64.AppImage",
        "url": "https://github.com/Haider328462/wonder-dev/releases/download/v0.3.0/Wonder-Dev-0.3.0-x86_64.AppImage",
        "sha256": "<hex sha256>",
        "size": 238453715
      }
    }
  }
  ```

- **Check**: the frontend runs `updateCheck` 4 s after startup and every 6 hours, and via
  **Wonder: Check for Updates** (View menu). It shows a sticky notification
  `Wonder Dev X is available (you have Y).` with **Update** / **Later**, plus status-bar
  item `wonder.update` (`$(cloud-download) Update X`).
- **Install** (`updateInstall`, IDE-only RPC — not part of the Rust daemon protocol):
  downloads the AppImage asset, verifies its SHA-256 and size, then:
  - **AppImage install** (`APPIMAGE` env set): copies the download next to the current
    AppImage, then the restart helper replaces it and relaunches.
  - **Unpacked install** (`~/Applications/Wonder-Dev` with `resources/app.asar` and the
    `wonder-dev` launcher): extracts the AppImage with `--appimage-extract` into a sibling
    staging directory, swaps it into place (keeping the previous directory as
    `Wonder-Dev.bak.<timestamp>`, pruning to two backups), and relaunches.
  - **Dev builds**: checks still work but `canInstall` is false and the notification opens
    the release page.
- **Restart helper**: `~/.cache/wonder-dev/restart-<ts>.sh`, logging to
  `~/.cache/wonder-dev/update.log`. It is double-forked through `setsid` so it is
  reparented to init — Theia's backend graceful shutdown terminates every descendant of
  the backend process tree, which would otherwise kill a direct child. It asks the
  Electron main and backend processes to quit, waits for them, swaps the files, and
  relaunches with the original arguments recorded by `LaunchStateContribution` in
  `~/.cache/wonder-dev/launch.json` (Electron rewrites `/proc/<pid>/cmdline` into one
  string, losing argument boundaries).
- **Progress**: backend pushes `onUpdateProgress` notifications (`checking`, `downloading`,
  `verifying`, `extracting`, `installing`, `restarting`, `done`, `error`); the status bar
  shows download percentage.

### Publishing a release

```sh
# 1. bump version in the three package.json files + WONDER_APP_VERSION
# 2. build engine, extension, bundles and package (see Building / Packaging)
cd applications/electron
../../node_modules/.bin/theia build --app-target="electron"
rm -rf dist && ../../node_modules/.bin/electron-builder -c.mac.identity=null --publish never
node scripts/write-update-manifest.js \
    --version 0.3.0 \
    --appimage dist/Wonder-Dev-0.3.0-x86_64.AppImage \
    --output dist/latest.json \
    --repo Haider328462/wonder-dev --tag v0.3.0 \
    --notes "What changed"
# 3. create the GitHub release and attach both assets
gh release create v0.3.0 dist/Wonder-Dev-0.3.0-x86_64.AppImage dist/latest.json \
    -R Haider328462/wonder-dev --title "Wonder Dev 0.3.0" --notes "…"
```

Test locally before publishing: write a manifest with the next version pointing at
`http://127.0.0.1:<port>/…`, serve the directory, and launch the installed app with
`WONDER_UPDATE_MANIFEST_URL=http://127.0.0.1:<port>/latest.json`.

## Code intelligence (0.3.0)

On top of the filesystem graph, the engine now analyses source files with
tree-sitter and maintains a separate code-intelligence index per workspace root.

- **Crate**: `engine/crates/wonder-code` — pure analysis + resolution.
  Languages: TypeScript, TSX, JavaScript, JSX, Rust (`.ts/.tsx/.js/.jsx/.mts/.cts/.mjs/.cjs/.rs`).
  Extracts imports (`import`, `export … from`, `require`, `import()`, Rust `use`,
  Rust `mod foo;` file-module declarations), exports and top-level symbols.
- **Engine** (`wonder-engine`): after every reconcile the worker incrementally
  reparses only files whose `(size, mtime)` signature changed, resolves module
  specifiers against the graph, and maintains a reverse dependency index
  (file → files that import it). When the workspace file set changes
  (adds/removes/renames), all stored specifiers are re-resolved *without
  reparsing*, so deleting a file turns its importers' edges into honest
  unresolved entries and creating a file can resolve previously-dangling
  imports. Files > 1 MiB or unreadable are skipped.
- **Daemon RPCs**: `code.info {path}` → imports/exports/symbols/dependents for
  one file; `code.edges {}` → all resolved file→file dependency edges (cap 50k);
  `code.stats {}` → analysed-file/edge/unresolved counters; `code.usages`
  (see *Symbol intelligence* below).
- **UI**: selecting a file in Wonder Graph shows a *Code* section in the side
  panel (clickable imports and "Used by" dependents, symbols/exports — each
  symbol expands to its usages). The *Code links* toolbar toggle draws
  dashed dependency edges on the canvas.
- **Honesty**: external packages and unresolvable local specifiers are reported
  as unresolved, never guessed. TS path aliases (`@/…`, tsconfig `paths`),
  `package.json`/`Cargo.toml` workspace mappings and Rust `#[path]` attributes
  are resolved project-aware through `ModuleResolver` (0.9.0); anything still
  unresolvable is reported as unresolved, never guessed. Symbol usages are
  syntax-resolved candidates — name collisions in unrelated scopes can produce
  extra matches (see the `estimated` flag).

### Project-aware module resolution (0.9.0)

`ModuleResolver` (`wonder-code/src/resolution.rs`) is loaded once per engine
from the workspace root and consulted for every import specifier before falling
back to structural resolution. It reads three optional config files (missing
files simply disable that resolver):

- **`tsconfig.json`** — `compilerOptions.paths` patterns (exact and single-`*`
  wildcards) with `baseUrl` prefixing; extension probing (`ts`, `tsx`, `js`,
  `jsx`, `d.ts`). `baseUrl` alone does not resolve bare specifiers — a matching
  `paths` pattern is required. `references`/`extends` are not followed.
- **`package.json`** — the workspace package's own `exports` map: exact keys,
  `./sub/*` wildcard patterns and array fallbacks, for the package `name` only.
  Conditional-exports objects (`{"import": …, "require": …}`) are not
  understood — one such value makes the whole map parse as empty, disabling
  `exports` resolution for that package. `imports` (`#alias`), `main`/
  `module`/`types` and `node_modules` packages are out of scope.
- **`Cargo.toml`** — `[workspace] members` paths; `use <member>::…` resolves to
  `<member>/src/lib.rs`/`main.rs` when the spec's first segment equals the
  member path string (so root-level members like `"alpha"` work; members in
  subdirectories like `"crates/beta"` do not). `crate::`/`self::`/`super::`
  stay structural (crate root assumed at workspace-root `src/`).
- **Rust `#[path = "…"]`** on `mod` declarations overrides the default module
  file location; `mod foo { }` inline modules produce symbols but no file edge.

Every candidate is verified against the workspace file set via the `exists`
predicate — nothing is guessed. Verified unresolved-honest: unknown aliases,
external packages and non-matching subpaths all report `resolved: null`.

**Config reload**: `tsconfig.json`, `package.json` and `Cargo.toml` are loaded
once at engine start and are *not* watched as config (only `.gitignore`/
`.mapignore` trigger a rescan-reload). Editing them requires restarting the
engine/daemon (IDE: *Restart Engine*) for new resolution rules to apply —
verified: a `paths` rewrite plus manual rescan left edges unchanged until
reopen.

## Symbol intelligence (0.4.0)

Building on the 0.3.0 file-level index, `wonder-code` now extracts identifier
*references* per file (declarations and binding positions excluded) and
resolves them to symbol definitions.

- **Reference extraction**: every identifier occurrence is classified
  (`call`, `member`, `member-call`, `plain`, `type`, `path`). Member refs
  record their object (`u` in `u.api()`), Rust path refs record the full
  `a::b::c` context. Import/export specifier positions are excluded.
- **Precise import bindings**: `ImportSpec.bindings` records local↔source
  name pairs (`named`/`default`/`namespace`), so `import { a as b }` resolves
  `b` → `a`. Rust `use` bindings and `mod foo;` namespace bindings are
  captured the same way; `pub use` creates a parallel re-export edge.
- **Usage resolution** (`UsageIndex`, built per query): matches references
  against definitions through direct imports, `export … from` re-export hops
  (alias-aware, ≤8 hops), `import * as ns` member access, `export *` and
  `use foo::*` globs, and same-file references. Results are tagged with a
  `via` (`sameFile`/`import`/`reexport`/`namespace`/`star`/`glob`) and an
  `estimated` flag — namespace/star/glob matches are name-level candidates,
  not binding-resolved facts.
- **Daemon RPC**: `code.usages {path, name}` → `{usages[], total, truncated}`
  (per-query cap 2000, per-file ref cap 2048). Unknown symbols return an
  empty result, never an error.
- **UI**: in the *Code* section, symbols are clickable — expanding one lists
  its usages (`file:line`, kind, `via`, `≈` for estimated) and clicking a
  usage opens the editor at that line.
- **Incremental**: usages reuse the same `(size, mtime)` signature cache as
  file-level analysis; only changed files are reparsed. `UsageIndex` is
  rebuilt per query — ~20 ms on a 2 000-file / 6 000-edge workspace.

## Code impact analysis (0.5.0)

Building on the 0.4.0 symbol-usage index, `code.impact.file` and
`code.impact.symbol` answer *"if I change this file or symbol, what else might be
affected?"*. Impact is a bounded graph traversal over the existing
file-dependency and symbol-usage edges — filesystem containment edges are never
treated as code relationships.

- **`wonder-code`** (`engine/crates/wonder-code`): `FileImpact` /
  `SymbolImpact` with `file_impact` / `symbol_impact`. Traversal is
  direction-explicit (`dependents` = what imports/uses this; `dependencies` =
  what this imports/uses), bounded by a configurable max depth, deduplicated,
  cycle-safe, and result-capped. Every result carries depth, the edge that
  reached it (`viaKind`/`viaSpec`/`viaLine`), a human-readable `path` chain
  explaining why it is included, plus provenance and an `estimated` flag.
  Estimated relationships are never presented as certain.
- **`wonder-service`**: `code_file_impact` / `code_symbol_impact` per root,
  returning `FileImpact` / `SymbolImpact`. Unknown files return
  `NODE_NOT_FOUND` (-32004); unknown symbols return an empty result, never an
  error. Per-root isolation is preserved — one root's results never leak into
  another.
- **`wonder-daemon`**: RPCs `code.impact.file {path, direction, depth, limit}`
  and `code.impact.symbol {path, name, direction, depth, limit}`; capability
  `"impact"` advertised in `initialize`.
- **IDE** (`wonder-protocol.ts`, `wonder-backend-service.ts`,
  `wonder-rpc-session.ts`, `wonder-client-service.ts`): typed DTOs
  (`FileImpactDto`, `SymbolImpactDto`, `FileImpactItemDto`,
  `SymbolImpactItemDto`) and `WonderRpcServer`/`WonderClientService` methods
  for both RPCs.
- **UI** (`wonder-graph-widget.tsx`): the *Code* section for a selected file
  now has an *Impact* group — direction toggle (Dependents / Dependencies),
  depth selector, *Analyze impact*, and a result list. Each result shows depth,
  the import spec/kind/line that reached it, a `why:` chain, and clicking a
  result opens the file at that line. Symbol rows also expose an *Impact*
  button listing potentially affected symbols (`affectedSymbol`, `≈` for
  estimated) with the same open-at-line behavior. Results are capped at 100 per
  query; truncation and emptiness are shown explicitly.

### Semantic-analysis evaluation (0.4.0)

Tree-sitter gives syntax-accurate definitions, imports/exports and
identifier occurrences, but cannot resolve types, overloads, trait impls or
macro-generated code. A language server (typescript-language-server,
rust-analyzer) would give semantic precision but adds a per-language external
process, startup cost, and workspace-root coupling that conflicts with the
multi-root daemon model. The chosen architecture keeps syntax analysis in the
Rust engine and marks uncertain matches (`estimated`) honestly; an LSP layer
can be added later behind the same `code.usages` RPC without changing the UI.

## Testing

### Rust

```sh
cd wonder-dev && cargo test --workspace
```

Covers ignore rules, scanning, graph, watcher and the daemon JSON-RPC protocol.

### IDE runtime E2E tests (CDP)

These scripts drive a **running** Eclipse Theia/Electron Wonder Dev window over
the Chrome DevTools Protocol; they do not launch the app themselves. Use a
disposable fixture workspace and run the app with `--remote-debugging-port`
(see Building); the script waits for the real frontend target (`/frontend/index.html`,
title containing `Wonder Dev`) before connecting so it never attaches to the splash
target.

**Single-root (28 checks):** fixture needs a Git repository with two modified
tracked files and a small TypeScript project where one file exports symbols used
by other files (the 0.8.1 fixture had `README.md`, `sub/extra.ts`,
`src/{app,consumer,reexport,service,util}.ts` with `src/app.ts` and `src/util.ts`
modified, `util.ts` exporting `helper`, `pool`, `added`, helper used by
`consumer.ts:2` and `service.ts:3`, and `reexport.ts` re-exporting `util.ts`):

```sh
cd wonder-ide/applications/electron
DISPLAY=:0 ../../node_modules/.bin/electron scripts/theia-electron-main.js \
    --no-sandbox --remote-debugging-port=9333 /tmp/opencode/wonder-ws \
    > /tmp/opencode/electron-e2e.log 2>&1 &

cd wonder-ide
node scripts/wonder-e2e.mjs --port 9333 --workspace /tmp/opencode/wonder-ws \
    --shots /tmp/opencode/wonder-shots
```

Covers: engine attach/status; Wonder Graph open/mount/canvas; text tree toggle;
search + hit select; editor open; graph reactivation; Code info (Used by/Exports/
Symbols); symbol usages; symbol impact; file impact; Git status + changed files +
changed symbols; Refresh Git; Git change impact; changed-file amber highlight on
canvas; tree↔radial layout; code-link edges (legend + indigo pixels on canvas);
toolbar Reload; live file modify/create generation bumps; search created file;
`.mapignore` + Rescan; daemon SIGKILL → graph error with Retry/Restart engine →
Retry recovery with a new daemon PID; graph tab close/reopen; sidebar Restart
Engine button. Screenshots land in `--shots`.

**Multi-root / lifecycle (30 checks):** fixture is a `.code-workspace` with two
Git repositories followed by one non-Git folder, each containing a small
TypeScript project with a modified tracked file in the Git roots (the 0.8.1
fixture used `/tmp/opencode/wonder-multiroot/{repo-a,repo-b,plain}` plus
`multi.code-workspace`):

```sh
cd wonder-ide/applications/electron
DISPLAY=:0 ../../node_modules/.bin/electron scripts/theia-electron-main.js \
    --no-sandbox --remote-debugging-port=9333 \
    /tmp/opencode/wonder-multiroot/multi.code-workspace \
    > /tmp/opencode/electron-multiroot.log 2>&1 &

cd wonder-ide
node scripts/wonder-e2e-multiroot.mjs --port 9333 \
    --workspace /tmp/opencode/wonder-multiroot/multi.code-workspace \
    --shots /tmp/opencode/wonder-multiroot-shots
```

Covers: three per-root daemons with matching `/proc/<pid>/cwd`; three-project
status bar; independent sidebar/graph root pickers and selection; search
isolation; Code info, symbol usages, code-link legend/pixels and Git status/
changed symbols/change impact per root; non-Git root error isolation; Restart
Engine restarting only the targeted first root; SIGKILL of one root's daemon
leaving the others healthy and recovering via Retry; removing the selected root
through `WorkspaceService.removeRoots` (picker shrinks, daemon detaches, widgets
fall back to the first root, workspace file updates, no code/search leak);
reattaching via `WorkspaceService.addRoot` (new daemon, picker/list/status bar
restored, root works in isolation); graph close/reopen in a multi-root workspace.
The script restores the three-root workspace file content/root order at the end.

Both scripts use raw DOM clicks because the sidebar Overview tab can be hidden
while another sidebar tab is active; Lumino tab close is driven by pointer
events over the close icon (not `click()`), matching the tab bar implementation.

Manual-only steps the scripts cannot drive: the native save dialog for *Export
Snapshot…* (verified separately: `export.preview`/`export.snapshot` RPCs return
valid `wonder-dev-graph` JSON and write only to the chosen path), and full app
close/relaunch (the runtime tests cover graph close/reopen and daemon
kill/restart within one app process).

## Known limitations

- `tree.list` is implemented end-to-end (daemon → backend → client) but has no UI
  consumer yet; it is kept for a future lazy-expanding tree view.
- Two workspace roots that canonicalize to the same directory share one session (the
  status bar counts canonical sessions).
- `wonder-server` (the Phase-1 loopback HTTP UI) is kept as a reference; the IDE does not
  use it.
- The graph caps `graph.view` output (engine truncates very large views); depth/focus
  controls keep the canvas responsive — measured 55 k-node scan in ~4 s, 133 ms view
  build, ~90 MB daemon RSS on `/usr/lib`.
- Unclean Electron shutdown (SIGKILL/crash) is handled: the backend watchdog
  (`WonderBackendService.startOrphanWatchdog`, Linux `/proc/self/stat` ppid poll)
  detects reparenting to init, disposes all sessions and exits, so daemons see
  stdin EOF and terminate. Verified: SIGKILL on the Electron main leaves zero
  backend/daemon processes after ~8 s; SIGTERM leaves none immediately.
- Live updates rely on per-directory inotify watches. A file created inside a
  brand-new directory in the sub-second window before that directory's watch is
  registered can be missed until the engine's periodic reconciliation (every
  120 s) or a manual rescan; scope rescans do descend into not-yet-known
  directories, so the practical gap is minimal.
- Code intelligence is syntax-based: file dependencies and symbol usages are
  resolved without type information, so shadowed names, same-named symbols in
  different scopes and dynamic property access can produce false positives
  (flagged `estimated` where detectable, otherwise silent). It resolves
  tsconfig path aliases, `package.json`/`Cargo.toml` workspace mappings and
  Rust `#[path]` attributes project-aware (0.9.0 — see *Project-aware module
  resolution* for exact coverage and the restart requirement for config
  edits), but there is no call-graph or type-aware impact analysis yet.
- Code-analysis perf (release daemon): 2 000 synthetic TS files / ~6 000 edges
  index in the initial scan; `code.stats` ~1 ms, `code.edges` ~43 ms,
  `code.info` ~2 ms; ~69 MB daemon RSS. On the real suite checkout:
  256 analysed files / 114 edges / 24 unresolved local imports.

## Semantic precision and incremental indexing (0.6.0)

### Incremental UsageIndex

The `UsageIndex` is now maintained incrementally instead of being rebuilt from
scratch on every query. The engine's `CodeIndex` caches the index after the
first build and refreshes it lazily when any file's facts or edges change
(`upsert`, `remove`, `reresolve_all`). Subsequent `code.usages`,
`code.impact.file` and `code.impact.symbol` queries reuse the cached index,
making repeated queries cheap and incremental updates proportional to the
affected portion of the project.

- **Build once**: the index is constructed on first use after indexing.
- **Invalidate on change**: every `upsert` (file added/changed/renamed),
  `remove` (file deleted) and `reresolve_all` (workspace file set changed) marks
  the index dirty; the next query rebuilds it from current facts.
- **Dependent safety**: changing a file's exports invalidates bindings in
  dependent files that reference those exports — the next query re-resolves
  them, so stale results are never returned.
- **Recovery**: `CodeIndex::rebuild_usage_index()` forces a full rebuild as a
  correctness fallback.
- **Per-root isolation**: each workspace root has its own `CodeIndex` and its
  own cached `UsageIndex`; one root's changes never affect another root's index.

### Semantic precision

Symbol resolution is now scope-aware:

- **Shadowed same-name symbols**: all definitions of a name within a file are
  retained (a `Vec` per `(file, name)` key) rather than collapsing to one.
  Same-file references are flagged `estimated` when multiple same-name
  definitions exist at different scopes, so ambiguity is exposed rather than
  silently resolved.
- **Unambiguous matches**: a single definition per name is not flagged
  estimated.
- **`scope_depth`**: `RefItem` and `DefInfo` carry an approximate lexical
  nesting depth (0 = module top level) as a scope-disambiguation hint —
  Tree-sitter alone cannot give compiler-precise scope.
- **Provenance preserved**: every result keeps its `via`
  (`sameFile`/`import`/`reexport`/`namespace`/`star`/`glob`) and `estimated`
  flag; consumers can distinguish confirmed, inferred, estimated and ambiguous
  matches.

### Semantic backend abstraction

`wonder-code` now defines a `SemanticBackend` trait with `TreeSitterBackend` as
the default implementation. The optional LSP adapter (TypeScript language server,
rust-analyzer) implements the same trait behind `LspSemanticBackend`/`SemanticRouter`,
so the engine, service, daemon and UI layers never depend on a specific server.
Tree-sitter remains the always-available fallback; an LSP backend is used when it
is installed and the protocol exchange succeeds, and honest `unavailable`/`unresolved`
answers are returned otherwise.

**LSP decision (0.6.0, superseded by 1.0.0)**: evaluated but not integrated for
0.6.0 because a per-language external LSP process adds startup cost, packaging
complexity, and per-root lifecycle management that conflicted with the multi-root
daemon model. 1.0.0 implemented the adapter behind the existing abstraction with
lazy per-root startup, bounded restart on crash, and a tree-sitter fallback.

### Performance (release daemon, synthetic fixtures)

| Measure | Before (rebuild/query) | After (cached index) |
|---------|----------------------|---------------------|
| Initial indexing, 2 000 files | ~15 s | ~15 s (unchanged) |
| First usage query | ~120 µs (builds index) | ~120 µs |
| Cached usage query | ~120 µs (rebuilds) | ~29 µs (4× faster) |
| Incremental update (1 of 2 000) | N/A (full rebuild) | ~10 ms |
| File impact, depth 3 | ~44 µs | ~44 µs |
| Symbol impact, depth 2 | ~10 ms | ~10 ms |

Repeated queries are ~4× faster after the first; incremental updates are
proportional to the changed file(s), not the whole project.

## Git-aware change intelligence (0.7.0)

### Architecture

0.7.0 adds a fourth intelligence layer — **Git intelligence** — alongside the
existing filesystem graph, file dependency graph, and symbol intelligence. The
new `wonder-git` Rust crate provides read-only Git operations via safe process
argument handling (no shell interpolation), keeping Git optional: Wonder Dev
continues to function when Git is unavailable.

The four layers remain distinct and are connected through well-defined interfaces:

1. **Filesystem graph** — what exists in the project (files, directories,
   containment, live changes).
2. **File dependency graph** — how files depend on one another (imports,
   exports, re-exports).
3. **Symbol intelligence** — how symbols are defined and used (declarations,
   references, bindings, impact).
4. **Git intelligence** — how the project changes over time (status, history,
   changed symbols, change impact).

### Git repository discovery

`GitRepo::discover()` searches upward from a workspace root (up to 10 directory
levels) to find a `.git` directory. Multiple repositories in one workspace are
supported — each root gets its own `GitRepo` and per-root isolation is
preserved. Non-Git directories, repositories with no commits, detached HEAD,
and missing Git executables are all handled gracefully.

### Working-tree change intelligence

`git.status` detects:
- Modified, added, deleted, renamed, and copied files
- Untracked files (optional)
- Staged vs unstaged changes (distinguishable)
- Merge conflicts
- Results are capped (default 500) to avoid overwhelming large repos

### Change-to-symbol intelligence

`git.changed-symbols` connects Git changes to symbol intelligence:

- For each changed file, identifies exported symbols defined in that file
- Identifies other files that reference those symbols (usage analysis)
- Flags exports/imports as changed when the file is added/modified
- Deleted files are reported with a note that previous definitions are only
  recoverable from Git history
- Results carry provenance and confidence metadata

### Change impact analysis

`git.change-impact` extends the existing bounded, cycle-safe impact traversal
to Git changes:

- Seeds traversal with changed files (depth 0)
- Finds files depending on changed files (`dependents` direction) or files
  that changed files depend on (`dependencies` direction)
- Finds symbol usages of changed symbols
- Traversal is bounded by max depth, result cap, deduplication, and cycle
  detection
- Every result includes depth, relationship type, path chain ("why"),
  provenance, and confidence

Supports impact analysis for entire working tree, staged changes, unstaged
changes, individual changed files, individual changed symbols, and changes
between two commits (`git.compare`).

### Git history intelligence

`git.history` provides:
- Current branch and HEAD commit
- Recent commits with metadata (author, committer, timestamp, subject)
- Files changed per commit (limited per commit)
- Path-filtered history
- Commit-to-commit comparison (`git.compare`)

### RPC methods

| RPC | Description |
|-----|-------------|
| `git.availability` | Check if Git is available + version |
| `git.status` | Working-tree status (staged/unstaged/untracked) |
| `git.history` | Recent commit history with changed files |
| `git.compare` | Compare two commits |
| `git.changed-symbols` | Symbol intelligence for changed files |
| `git.change-impact` | Impact analysis from Git changes |

All RPCs are read-only. No commits, pushes, fetches, checkouts, or history
rewrites are performed.

### UI

Git intelligence is integrated into the Wonder Graph sidebar:

- Git changes header with branch, HEAD commit, clean/dirty state, and
  staged/untracked/conflicted counts (or an explicit "Git unavailable" note)
- Changed files list with change type, staged/unstaged/untracked state, and path;
  clicking a file opens it in the editor
- Refresh Git button for the status/list
- Changed symbols panel showing symbols defined in changed files, export/import
  change flags, and cross-file references
- Change impact analysis with direction/depth controls and click-to-navigate
  affected files and symbols

Changed files are highlighted on the canvas (amber node outline/dot), distinct
from selection and code-link edges. Git change information is never conflated
with filesystem existence or semantic dependency edges.

### Security

All Git operations are read-only. No commits, pushes, pulls, fetches,
checkouts, resets, cleans, or history rewrites are performed. User Git
configuration is never modified. No credentials or remote URLs are exposed in
the UI or logs. Process arguments are passed directly (no shell
interpolation), preventing shell injection.

### Performance

Measured on the real suite checkout (~256 files, Git repo):

| Measure | Time |
|---------|------|
| Repository discovery | < 5 ms |
| Status refresh | < 10 ms |
| Commit history (50 commits) | < 50 ms |
| Changed-symbol extraction | < 30 ms |
| Change-impact query | < 100 ms |

Memory usage is negligible — Git state is cached per root and invalidated on
change.



## Hybrid semantic intelligence (1.0.0)

1.0.0 adds an optional, language-server-backed semantic layer behind the existing
`SemanticBackend` abstraction, plus project-aware resolution diagnostics and live
configuration reload. The default experience is unchanged: tree-sitter structural
analysis always works with no external processes installed.

### Architecture

- `wonder-lsp` crate: `LspManager` (per-root sessions, `status()`, `semantic_query`
  routing, `config_changed()`), `LspSemanticBackend` (implements `SemanticBackend`,
  provenance `lsp-typescript` / `lsp-rust-analyzer`), `SemanticRouter` (picks a
  backend per language/file), `LspClient` (framed stdio JSON-RPC), and `LspSession`
  (initialize/ready handshake, document sync, definition/references/hover/calls,
  crash detection with bounded restart, clean shutdown). A mock binary
  (`wonder-lsp-mock`) exercises lifecycle/crash/timeout paths in tests.
- `wonder-code` semantic model: `SemanticAnswer` with `status`
  (`resolved`/`ambiguous`/`unresolved`/`unavailable`), `confidence`
  (`confirmed`/`estimated`), per-target `backend` provenance, and `truncated`.
  Honest-unresolved is a contract: missing or failed language servers never
  fabricate targets.
- `wonder-engine`: holds `lsp: Arc<LspManager>`; `reload_project_config()` reloads
  the `ModuleResolver`, re-resolves stored specifiers, and nudges language servers
  to re-read config — no engine restart.
- `wonder-service` / `wonder-daemon` / RPC: `semantic.status`, `semantic.query`
  (definition/references/hover/calls), and `resolution.diagnostics` (active features
  plus counters). The frontend client and Theia RPC session expose all three.

### Language servers

- TypeScript: `typescript-language-server` (and `tsserver`/typescript package).
- Rust: `rust-analyzer` (or `rust-analyzer` binary on PATH).
- Detection is per root; if a server is missing or fails to start, the backend
  reports `error`/`unavailable` and tree-sitter structural results remain
  available. Install instructions are in the project README; the IDE does not
  install or modify system-wide tooling.

### UI

- The graph widget gains a Semantic panel per symbol with Definition / References
  / Hover / Calls actions, showing status, confidence, backend provenance and
  targets; it also displays backend readiness and refreshes on attach/manual refresh.
- The Overview sidebar shows a Resolution line with active features and counters
  (tsconfig paths, package exports, Cargo workspace members, unresolved local).

### Resolution diagnostics and live reload

- `resolution.diagnostics` reports `features` plus best-effort counters:
  `tsconfigPaths`, `packageExports`, `cargoWorkspace`, `unresolvedLocal`.
  Counters are incremented by `ModuleResolver` (shared across per-file clones) and
  are exposed through the service/engine. They are diagnostic, not correctness
  guarantees: a specifier resolved through a mechanism is counted once per
  resolution attempt.
- `tsconfig.json`/`jsconfig.json`/`package.json`/`Cargo.toml` changes are watched
  as project config: the engine reloads the resolver, re-resolves the graph, and
  notifies language servers to re-read config. No restart is required.

### Benchmarking

`wonder-bench` includes a semantic section: cold `semantic.status`, per-backend
states, first query including language-server spawn, repeated `references` latency,
status counts (resolved/ambiguous/unresolved/unavailable/truncated), and RSS after
queries. When no backend is installed the section reports honest `unavailable`
results instead of failing. Run with `cargo run -p wonder-bench -- synthetic
--files 2000` or `real --root <path>`.

### Verification (2026-12-19)

- `cargo test --workspace`: all pass (104 tests including new resolution counter
  tests in `wonder-code`/`wonder-service` and LSP integration tests in
  `wonder-lsp`).
- `npx tsc -b --force` in `wonder-ide/theia-extensions/wonder-dev`: clean.
- New: `resolution_counters_track_mechanisms_and_unresolved_local`,
  `resolution_diagnostics_count_tsconfig_path_resolutions`.

### Limitations / deferred

- LSP coverage is per-language-server capability; custom servers, multi-root
  shared servers, and workspace-folder semantics beyond basic support are not
  fully modeled. `calls` and `hover` depend on server support; unsupported kinds
  return `unavailable` rather than guessing.
- Resolution counters are best-effort counts of resolution attempts, not unique
  specifiers; nested `tsconfig`/`extends` chains, `imports`, conditional exports,
  subdirectory Cargo members and `node_modules` dependencies remain unsupported
  (see 0.9.0 limitations).
- `tree.list` UI consumer and the export Snapshot save dialog remain deferred.
