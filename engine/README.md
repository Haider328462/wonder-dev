# Wonder Dev

A living, automatically maintained map of your codebase. The folder on disk is the source of
truth; the graph is a derived view kept in a local cache **outside** your repository.

This is the **Phase 1 vertical slice** of the product specification: a Rust core plus a local
graph UI. It is not yet the Code - OSS editor shell (see "Status").

## Run

    cargo build --release
    ./target/release/wonder /path/to/your/project
    # open the printed http://127.0.0.1:PORT/?t=TOKEN link

Options: `--port N`, `--ignore-gitignore`. Set `WONDER_EDITOR=code` (a single command name) to
enable "Open in editor" from the Inspector.

## Test

    cargo test --workspace

## Layout

| Crate | Role |
|---|---|
| `wonder-core` | shared types, ids, versions |
| `wonder-ignore` | built-in + `.mapignore` + `.gitignore` + user rules, with explanations |
| `wonder-graph` | node/edge model, stable ids, rename detection, generations, cache |
| `wonder-scan` | iterative, bounded, symlink-safe scanner |
| `wonder-watch` | per-directory notify watcher with debounce (excluded trees never watched) |
| `wonder-engine` | worker thread: scan, watch, reconcile, recover, persist |
| `wonder-server` | loopback HTTP API + web UI (`wonder` binary) |

## Guarantees implemented

- Nothing is ever written into the project; cache lives in `$XDG_CACHE_HOME/wonder-dev`.
- Watcher events are hints: failures trigger a full reconciliation; a periodic safety scan runs.
- Freshness is never reported as current while the watcher is degraded.
- API: loopback only, per-run token, Host check, strict CSP, path-traversal and symlink-escape
  refusal, excluded files (e.g. `.env`) cannot be previewed.
- No network, no telemetry, no AI.

## Status / not yet built

Code - OSS shell integration, Git status overlays and export-to-repo workflow, SQLite storage
(a versioned JSON cache is used for now), relationship graphs, Windows/macOS.

The desktop IDE (repository root, Theia + Electron) drives this engine through
`wonder-daemon` — see `docs/wonder-dev.md`. Multi-root workspaces are
supported there by running one daemon per workspace root; the engine itself remains
single-root per process. `wonder-server` (the `wonder` binary below) is the Phase-1
reference UI and is not used by the IDE.
