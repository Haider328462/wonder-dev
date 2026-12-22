//! The engine ties scanning, ignore rules, the graph, the watcher and the cache together.
//! All filesystem work happens on one worker thread; readers only take short read locks.
//!
//! Additive Phase 2 capabilities: push events to a listener (used by the stdio daemon),
//! cooperative cancellation for fast shutdown, and a panic boundary that marks the map as
//! failed instead of leaving poisoned locks or a silently dead worker.

use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;
use wonder_code::{self, CodeIndex, FileFacts, Language, ModuleResolver};
use wonder_lsp::LspManager;
use wonder_sig::{self, SigGraph};
use wonder_core::*;
use wonder_graph::{cache_file_for, Entry, Graph, Scope};
use wonder_ignore::{Decision, IgnoreConfig, IgnoreEngine};
use wonder_watch::{WatchHandle, WatchMsg, RESCAN_BACKOFF_MS};

/// Safety-net reconciliation interval while the watcher looks healthy.
const PERIODIC_SECS: u64 = 120;
const MAX_DIAGNOSTICS: usize = 200;

/// Events emitted by the engine worker. They are hints to refresh a view; the graph and status
/// queries remain the source of truth.
#[derive(Debug, Clone)]
pub enum EngineEvent {
    GraphChanged {
        generation: u64,
        at_ms: u64,
        /// True for a full reconciliation (startup, rescan, ignore change, recovery).
        reset: bool,
        change: ChangeSet,
    },
    StatusChanged(Status),
    Diagnostics(Vec<Diagnostic>),
    /// The worker thread stopped unexpectedly (panic). The engine can no longer scan; the daemon
    /// exits so its supervisor can start a fresh process.
    WorkerStopped {
        message: String,
    },
}

pub type EngineListener = Arc<dyn Fn(EngineEvent) + Send + Sync + 'static>;

pub struct State {
    pub graph: Graph,
    pub ignore: Arc<IgnoreEngine>,
    pub freshness: Freshness,
    pub diagnostics: VecDeque<Diagnostic>,
    pub watcher_error: Option<String>,
    pub worker_error: Option<String>,
    pub watched_dirs: usize,
    pub last_reconcile_ms: u64,
    pub excluded_seen: usize,
    pub busy: bool,
    pub restored_from_cache: bool,
    /// Code-intelligence index: imports/exports/symbols per source file plus the
    /// reverse dependency index. Kept separate from the filesystem graph.
    pub code: CodeIndex,
    /// Project-aware module resolver: tsconfig paths, package.json exports,
    /// Cargo workspace members — falls back to structural resolution when no
    /// config files are present.
    pub resolver: ModuleResolver,
    /// Optional language-server semantic backends (typescript/rust-analyzer).
    /// Lazily started on first semantic query; tree-sitter remains the
    /// structural fallback. One manager per workspace root.
    pub lsp: Arc<LspManager>,
    /// Software Intelligence Graph: unified typed node/edge graph fed by the
    /// code index (structural + usage layers), heuristics (semantic layer)
    /// and runtime ingestion. Kept in sync inside `sync_code`.
    pub sig: SigGraph,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub ipc_version: u32,
    pub root_name: String,
    pub freshness: Freshness,
    pub generation: u64,
    pub nodes: usize,
    pub edges: usize,
    pub excluded_seen: usize,
    pub watched_dirs: usize,
    pub watcher_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_error: Option<String>,
    pub last_reconcile_ms: u64,
    pub restored_from_cache: bool,
    pub busy: bool,
}

enum Cmd {
    Dirty(Vec<PathBuf>),
    Rescan(String),
    WatcherFailed(String),
    Shutdown,
}

pub struct Engine {
    root: PathBuf,
    state: Arc<RwLock<State>>,
    tx: SyncSender<Cmd>,
    worker: Option<std::thread::JoinHandle<()>>,
    cancel: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
}

impl Engine {
    pub fn open(root: &Path, cfg: IgnoreConfig) -> std::io::Result<Engine> {
        Self::open_with_listener(root, cfg, Arc::new(|_| {}))
    }

    /// Open an engine and receive push events on `listener`. The listener runs on the engine worker
    /// thread and must be quick and must not call back into the engine.
    pub fn open_with_listener(root: &Path, cfg: IgnoreConfig, listener: EngineListener) -> std::io::Result<Engine> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "workspace root is not a directory"));
        }
        let root_name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "workspace".into());
        let cache_path = cache_file_for(&root);
        let cached = Graph::load(&cache_path);
        let restored = cached.is_some();
        let graph = cached.unwrap_or_else(|| Graph::new(&root_name));
        let ignore = Arc::new(IgnoreEngine::load(&root, cfg.clone()));
        // SIG cache is a hint, not truth: the startup full scan re-syncs every
        // file and prunes anything that changed while the engine was closed.
        let sig = SigGraph::load(&wonder_sig::sig_cache_file_for(&root))
            .unwrap_or_else(|| SigGraph::new(&root_name));
        let state = Arc::new(RwLock::new(State {
            graph,
            ignore,
            freshness: if restored { Freshness::Updating } else { Freshness::Indexing },
            diagnostics: VecDeque::new(),
            watcher_error: None,
            worker_error: None,
            watched_dirs: 0,
            last_reconcile_ms: 0,
            excluded_seen: 0,
            busy: true,
            restored_from_cache: restored,
            code: CodeIndex::default(),
            resolver: ModuleResolver::load(&root),
            lsp: Arc::new(LspManager::new(root.clone())),
            sig,
        }));

        let (tx, rx) = mpsc::sync_channel::<Cmd>(EVENT_QUEUE);
        let overflow = Arc::new(AtomicBool::new(false));
        let cancel = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let worker = {
            let w = Worker {
                root: root.clone(),
                cfg,
                cache_path,
                state: state.clone(),
                overflow: overflow.clone(),
                cancel: cancel.clone(),
                listener,
            };
            let sink_tx = tx.clone();
            let sink_overflow = overflow.clone();
            let worker_alive = alive.clone();
            let worker_cancel = cancel.clone();
            std::thread::Builder::new()
                .name("wonder-engine".into())
                .spawn(move || {
                    let sink = move |m: WatchMsg| {
                        let cmd = match m {
                            WatchMsg::Dirty(p) => Cmd::Dirty(p),
                            WatchMsg::Failed(e) => Cmd::WatcherFailed(e),
                        };
                        if sink_tx.try_send(cmd).is_err() {
                            sink_overflow.store(true, Ordering::SeqCst);
                        }
                    };
                    let outcome = catch_unwind(AssertUnwindSafe(|| w.run(rx, sink)));
                    worker_alive.store(false, Ordering::SeqCst);
                    let failure = match outcome {
                        Ok(()) => {
                            if worker_cancel.load(Ordering::SeqCst) {
                                None
                            } else {
                                Some("engine worker stopped unexpectedly".to_string())
                            }
                        }
                        Err(payload) => {
                            let detail = if let Some(s) = payload.downcast_ref::<&str>() {
                                (*s).to_string()
                            } else if let Some(s) = payload.downcast_ref::<String>() {
                                s.clone()
                            } else {
                                "unknown panic payload".to_string()
                            };
                            Some(format!("engine worker panicked: {detail}"))
                        }
                    };
                    if let Some(message) = failure {
                        w.mark_failed(&message);
                    }
                })?
        };
        Ok(Engine { root, state, tx, worker: Some(worker), cancel, alive })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Semantic-backend manager for this root (language-server sessions).
    pub fn lsp(&self) -> Arc<LspManager> {
        self.state().lsp.clone()
    }

    /// Read-only state guard. A poisoned lock is recovered so a previous panic cannot take down
    /// status queries; the worker reports the failure separately.
    pub fn state(&self) -> RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Write guard for out-of-band mutations that the worker does not own
    /// (currently: runtime-trace ingestion into the SIG). Short critical
    /// sections only — the worker may hold this lock during a reconcile.
    pub fn state_write(&self) -> RwLockWriteGuard<'_, State> {
        self.state.write().unwrap_or_else(|e| e.into_inner())
    }

    fn status_from(state: &State) -> Status {
        Status {
            ipc_version: IPC_VERSION,
            root_name: state.graph.root_name.clone(),
            freshness: state.freshness,
            generation: state.graph.generation,
            nodes: state.graph.node_count(),
            edges: state.graph.edge_count(),
            excluded_seen: state.excluded_seen,
            watched_dirs: state.watched_dirs,
            watcher_error: state.watcher_error.clone(),
            engine_error: state.worker_error.clone(),
            last_reconcile_ms: state.last_reconcile_ms,
            restored_from_cache: state.restored_from_cache,
            busy: state.busy,
        }
    }

    /// True while the engine worker thread is running and able to reconcile changes.
    pub fn is_worker_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub fn rescan(&self) -> bool {
        if self.cancel.load(Ordering::SeqCst) {
            return false;
        }
        self.tx.try_send(Cmd::Rescan("manual rescan".into())).is_ok()
    }

    pub fn status(&self) -> Status {
        Self::status_from(&self.state())
    }

    pub fn explain(&self, rel: &str) -> Decision {
        let root = self.root.clone();
        let ignore = {
            let s = self.state();
            s.ignore.clone()
        };
        let abs = root.join(rel);
        let is_dir = std::fs::symlink_metadata(&abs).map(|m| m.is_dir()).unwrap_or(false);
        ignore.decide(rel, is_dir)
    }

    /// Stop the worker, interrupting an in-progress scan through the cancellation flag.
    pub fn close(&mut self) {
        self.cancel.store(true, Ordering::SeqCst);
        let _ = self.tx.try_send(Cmd::Shutdown);
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
        // Language-server processes must not outlive the engine.
        let lsp = self.state().lsp.clone();
        lsp.shutdown();
    }

    /// Block until the worker is idle and the map has been built at least once. For tests and CLIs.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let end = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < end {
            {
                let s = self.state();
                if !s.busy && s.graph.generation > 0 {
                    return true;
                }
            }
            if !self.is_worker_alive() {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.close();
    }
}

/// Provenance label for the SIG node/edge metadata.
fn lang_label(lang: Language) -> &'static str {
    match lang {
        Language::TypeScript => "typescript",
        Language::Tsx => "tsx",
        Language::JavaScript => "javascript",
        Language::Rust => "rust",
    }
}

/// Adapt tree-sitter `FileFacts` to the SIG input shape. Called before
/// `code.upsert`, so import `resolved` fields are not yet populated — SIG
/// dependency edges come from `refresh_sig_layers` instead.
fn sig_facts_input(facts: &FileFacts) -> wonder_sig::FileFactsInput {
    wonder_sig::FileFactsInput {
        imports: facts
            .imports
            .iter()
            .map(|i| wonder_sig::ImportInput {
                spec: i.spec.clone(),
                kind: i.kind,
                line: i.line,
                resolved: i.resolved.clone(),
                names: i.names.clone(),
                // Resolution hasn't run yet at this point; dependency sync
                // recomputes this flag from post-resolution facts.
                unresolved_candidate: false,
                test_scope: i.test_scope,
            })
            .collect(),
        exports: facts
            .exports
            .iter()
            .map(|e| wonder_sig::ExportInput {
                name: e.name.clone(),
                kind: e.kind.to_string(),
                local: e.local.clone(),
                line: e.line,
            })
            .collect(),
        symbols: facts
            .symbols
            .iter()
            .map(|s| wonder_sig::SymbolInput {
                name: s.name.clone(),
                qualified: s.qualified.clone(),
                kind: s.kind.clone(),
                line: s.line,
                end_line: s.end_line,
                exported: s.exported,
                test_scope: s.test_scope,
            })
            .collect(),
        truncated: facts.truncated,
    }
}

fn via_label(via: wonder_code::UsageVia) -> &'static str {
    match via {
        wonder_code::UsageVia::SameFile => "sameFile",
        wonder_code::UsageVia::Import => "import",
        wonder_code::UsageVia::Reexport => "reexport",
        wonder_code::UsageVia::Namespace => "namespace",
        wonder_code::UsageVia::Star => "star",
        wonder_code::UsageVia::Glob => "glob",
    }
}

/// Map a resolved usage edge onto SIG node ids, falling back to the file node
/// when the precise symbol node is absent (e.g. alias-only exports).
fn sig_usage_edge(sig: &SigGraph, e: &wonder_code::ResolvedUsageEdge) -> Option<wonder_sig::UsageEdgeInput> {
    let from = match &e.from_symbol {
        Some((name, line)) => {
            let sid = wonder_sig::symbol_node_id(&e.from_file, name, *line);
            if sig.node(&sid).is_some() {
                sid
            } else {
                wonder_sig::file_node_id(&e.from_file)
            }
        }
        None => wonder_sig::file_node_id(&e.from_file),
    };
    let to = if e.to_line > 0 {
        let sid = wonder_sig::symbol_node_id(&e.to_file, &e.to_name, e.to_line);
        if sig.node(&sid).is_some() {
            sid
        } else {
            wonder_sig::file_node_id(&e.to_file)
        }
    } else {
        wonder_sig::file_node_id(&e.to_file)
    };
    let kind = if matches!(e.ref_kind, "call" | "member-call") {
        wonder_sig::EdgeKind::Calls
    } else {
        wonder_sig::EdgeKind::References
    };
    Some(wonder_sig::UsageEdgeInput {
        from,
        to,
        kind,
        estimated: e.estimated,
        via: via_label(e.via).to_string(),
        line: e.line,
    })
}

/// Refresh the SIG's derived layers after any code-index mutation: per-file
/// dependency edges (order-independent), the resolved usage layer, and the
/// derived semantic edges (feature relations, test edges).
fn refresh_sig_layers(code: &mut CodeIndex, sig: &mut SigGraph, resolver: &ModuleResolver) {
    let dep_inputs: Vec<(String, Vec<wonder_sig::ImportInput>)> = code
        .iter_files()
        .map(|(rel, facts, _, lang)| {
            (
                rel.to_string(),
                facts
                    .imports
                    .iter()
                    .map(|i| wonder_sig::ImportInput {
                        spec: i.spec.clone(),
                        kind: i.kind,
                        line: i.line,
                        resolved: i.resolved.clone(),
                        names: i.names.clone(),
                        // Post-resolution facts: a spec that failed to resolve
                        // but *could* point at a workspace file is a genuine
                        // unresolved import; external packages are not.
                        unresolved_candidate: i.resolved.is_none()
                            && resolver.might_resolve(&i.spec, lang),
                        test_scope: i.test_scope,
                    })
                    .collect(),
            )
        })
        .collect();
    for (rel, imports) in dep_inputs {
        sig.sync_file_dependencies(&rel, &imports);
    }
    let usage = code.resolved_usage_edges();
    let inputs: Vec<wonder_sig::UsageEdgeInput> = usage
        .iter()
        .filter_map(|e| sig_usage_edge(sig, e))
        .collect();
    sig.set_usage_edges(inputs);
    sig.rebuild_derived_edges();
}

struct Worker {
    root: PathBuf,
    cfg: IgnoreConfig,
    cache_path: PathBuf,
    state: Arc<RwLock<State>>,
    overflow: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    listener: EngineListener,
}

/// Code-analysis candidate: (rel, language, size, mtime_secs).
type CodeCand = (String, Language, u64, u64);

impl Worker {
    fn rd(&self) -> RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(|e| e.into_inner())
    }

    fn wr(&self) -> std::sync::RwLockWriteGuard<'_, State> {
        self.state.write().unwrap_or_else(|e| e.into_inner())
    }

    fn emit(&self, event: EngineEvent) {
        (self.listener)(event);
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn status_now(&self) -> Status {
        Engine::status_from(&self.rd())
    }

    fn emit_status(&self) {
        self.emit(EngineEvent::StatusChanged(self.status_now()));
    }

    fn push_diags(&self, items: Vec<Diagnostic>) {
        if items.is_empty() {
            return;
        }
        {
            let mut s = self.wr();
            for d in &items {
                s.diagnostics.push_back(d.clone());
            }
            while s.diagnostics.len() > MAX_DIAGNOSTICS {
                s.diagnostics.pop_front();
            }
        }
        self.emit(EngineEvent::Diagnostics(items));
    }

    fn note(&self, level: &str, msg: impl Into<String>) {
        self.push_diags(vec![Diagnostic { at_ms: now_ms(), level: level.into(), message: msg.into() }]);
    }

    fn set_busy(&self, f: Freshness) {
        {
            let mut s = self.wr();
            s.busy = true;
            s.freshness = f;
        }
        self.emit_status();
    }

    fn mark_failed(&self, message: &str) {
        {
            let mut s = self.wr();
            s.busy = false;
            s.freshness = Freshness::Error;
            s.worker_error = Some(message.to_string());
            s.diagnostics.push_back(Diagnostic { at_ms: now_ms(), level: "error".into(), message: message.to_string() });
            while s.diagnostics.len() > MAX_DIAGNOSTICS {
                s.diagnostics.pop_front();
            }
        }
        let status = self.status_now();
        self.emit(EngineEvent::Diagnostics(vec![Diagnostic { at_ms: now_ms(), level: "error".into(), message: message.to_string() }]));
        self.emit(EngineEvent::StatusChanged(status));
        self.emit(EngineEvent::WorkerStopped { message: message.to_string() });
    }

    fn finish(&self, watcher: &mut Option<WatchHandle>) {
        // Re-sync watches to the directories now in the graph.
        let dirs: Vec<PathBuf> = {
            let s = self.rd();
            s.graph.dir_paths().into_iter().map(|r| if r.is_empty() { self.root.clone() } else { self.root.join(r) }).collect()
        };
        let mut err: Option<String> = None;
        let mut watched = 0;
        match watcher {
            Some(w) => {
                let failed = w.sync(&dirs);
                watched = w.watched_count();
                if let Some((p, e)) = failed.first() {
                    err = Some(format!("{} director{} could not be watched (first: {} — {e}). Falling back to periodic reconciliation.", failed.len(), if failed.len() == 1 { "y" } else { "ies" }, p.display()));
                }
            }
            None => err = Some("filesystem watcher unavailable; using periodic reconciliation".into()),
        }
        let snapshot = {
            let mut s = self.wr();
            s.watched_dirs = watched;
            s.watcher_error = err;
            s.last_reconcile_ms = now_ms();
            s.busy = false;
            s.freshness = if s.watcher_error.is_some() { Freshness::WatcherDegraded } else { Freshness::UpToDate };
            let fs_gen = s.graph.generation;
            s.sig.note_fs_generation(fs_gen);
            s.graph.clone()
        };
        if let Err(e) = snapshot.save(&self.cache_path) {
            self.note("warn", format!("could not write cache: {e}"));
        }
        let sig_path = wonder_sig::sig_cache_file_for(&self.root);
        {
            let s = self.rd();
            if let Err(e) = s.sig.save(&sig_path) {
                self.note("warn", format!("could not write SIG cache: {e}"));
            }
        }
        // GC stale SIG caches: keep this workspace's plus the 4 most recent.
        if let Some(dir) = sig_path.parent() {
            let keep = sig_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            let removed = wonder_sig::gc_sig_caches(dir, &keep, 4);
            if removed > 0 {
                self.note("info", format!("pruned {removed} stale SIG cache file(s)"));
            }
        }
        self.emit_status();
    }

    fn root_readable(&self) -> bool {
        std::fs::read_dir(&self.root).is_ok()
    }

    fn emit_graph(&self, cs: ChangeSet, reset: bool) {
        self.emit(EngineEvent::GraphChanged {
            generation: cs.generation,
            at_ms: cs.at_ms,
            reset,
            change: cs,
        });
    }


    /// Collect analysis candidates from scan entries. Returns
    /// (candidates, keep_set, oversized_rels):
    /// - candidates: supported files within the size cap → (rel, lang, size, mtime)
    /// - keep_set: same rels — the "keep" set for full-scan retain
    /// - oversized_rels: supported files over the cap → must be dropped from the index
    fn code_scan<'a>(
        entries: impl Iterator<Item = &'a Entry>,
    ) -> (Vec<CodeCand>, HashSet<String>, Vec<String>) {
        let mut cands = Vec::new();
        let mut keep = HashSet::new();
        let mut oversized = Vec::new();
        for e in entries {
            if e.kind != NodeKind::File {
                continue;
            }
            let Some(lang) = wonder_code::language_for_path(&e.rel) else { continue };
            if e.size > wonder_code::MAX_ANALYSED_FILE_BYTES {
                oversized.push(e.rel.clone());
                continue;
            }
            keep.insert(e.rel.clone());
            cands.push((e.rel.clone(), lang, e.size, e.modified.unwrap_or(0)));
        }
        (cands, keep, oversized)
    }

    /// Incrementally update the code index after a reconcile.
    /// - `cands`: files seen in this scan (full or scoped); reparsed only when their
    ///   (size, mtime) signature differs from what was last analysed.
    /// - `removed`: rel paths deleted/renamed-away — facts and edges dropped.
    /// - `renamed`: (old, new) path pairs — SIG node identity is preserved.
    /// - `keep`: when `Some`, the index is first pruned to exactly these rels
    ///   (full scans only; scoped updates must not drop untouched files).
    /// - `reresolve`: when the workspace file set changed, re-resolve every
    ///   stored file's specifiers so dangling/unresolved edges are corrected.
    fn sync_code(
        &self,
        cands: Vec<CodeCand>,
        removed: &[String],
        renamed: &[(String, String)],
        keep: Option<HashSet<String>>,
        reresolve: bool,
        oversized: &[String],
    ) {
        if self.cancelled() {
            return;
        }
        // Phase 1: under a read lock, keep only files whose signature changed.
        let stale: Vec<CodeCand> = {
            let s = self.rd();
            cands
                .into_iter()
                .filter(|(rel, _, size, mtime)| s.code.signature(rel) != Some((*size, *mtime)))
                .collect()
        };
        // Files that left the supported set entirely (oversized, vanished kind)
        // are handled via `removed`/`keep`; nothing else to do for unchanged files.
        let mut parsed: Vec<(String, Language, u64, u64, wonder_code::FileFacts)> = Vec::new();
        for (rel, lang, size, mtime) in stale {
            if self.cancelled() {
                return;
            }
            let abs = self.root.join(&rel);
            let Ok(bytes) = std::fs::read(&abs) else { continue };
            if bytes.len() as u64 > wonder_code::MAX_ANALYSED_FILE_BYTES {
                continue; // grew past the cap; keep-set/retain handles removal
            }
            let src = String::from_utf8_lossy(&bytes);
            let facts = wonder_code::analyze(lang, &src);
            parsed.push((rel, lang, size, mtime, facts));
        }
        // Phase 2: apply under the write lock, resolving imports against the
        // freshly reconciled graph.
        {
            let mut s = self.wr();
            // Clone before the mutable destructure of `s` so closures can borrow
            // the resolver independently of `code`/`graph`.
            let resolver_cfg = s.resolver.clone();
            let State { graph, code, sig, .. } = &mut *s;
            let exists = |r: &str| {
                graph
                    .by_rel(r)
                    .map(|n| n.kind == NodeKind::File)
                    .unwrap_or(false)
            };
            // SIG: preserve node identity across renames before upserts.
            for (old, new) in renamed {
                sig.rename_file(old, new);
            }
            for (rel, lang, size, mtime, facts) in parsed {
                let rc = &resolver_cfg;
                let resolver = |spec: &str| match lang {
                    Language::Rust => rc.resolve_rust(spec, &rel, &exists),
                    _ => rc.resolve_js(spec, &rel, &exists),
                };
                // SIG sync happens before `facts` moves into the code index.
                sig.sync_file(&rel, lang_label(lang), &sig_facts_input(&facts));
                code.upsert(&rel, lang, facts, (size, mtime), &resolver);
            }
            for rel in removed {
                code.remove(rel);
                sig.remove_file(rel);
            }
            if let Some(keep) = keep {
                code.retain_files(&keep);
                sig.retain_files(&keep);
            }
            // Oversized supported files are disclosed as skipped, not silently
            // absent — they were removed above, so record the reason after.
            for rel in oversized {
                sig.note_file_skipped(rel, "oversized");
            }
            if reresolve {
                let rc = &resolver_cfg;
                let resolver = |rel: &str, lang: Language, spec: &str| match lang {
                    Language::Rust => rc.resolve_rust(spec, rel, &exists),
                    _ => rc.resolve_js(spec, rel, &exists),
                };
                code.reresolve_all(&resolver);
            }
            refresh_sig_layers(code, sig, &resolver_cfg);
        }
    }

    /// Reload `ModuleResolver` and re-resolve stored specifiers after a
    /// project-config change, then nudge language servers to re-read config.
    fn reload_project_config(&self) {
        let resolver = ModuleResolver::load(&self.root);
        {
            let mut s = self.wr();
            s.resolver = resolver;
            let rc = s.resolver.clone();
            let State { graph, code, sig, .. } = &mut *s;
            let exists = |r: &str| {
                graph
                    .by_rel(r)
                    .map(|n| n.kind == NodeKind::File)
                    .unwrap_or(false)
            };
            let resolve = |rel: &str, lang: Language, spec: &str| match lang {
                Language::Rust => rc.resolve_rust(spec, rel, &exists),
                _ => rc.resolve_js(spec, rel, &exists),
            };
            code.reresolve_all(&resolve);
            refresh_sig_layers(code, sig, &rc);
        }
        self.rd().lsp.config_changed();
        self.note("info", "project configuration changed; resolution updated");
    }

    /// Rel paths that disappeared according to a ChangeSet (removals + rename sources).
    fn removed_rels(cs: &ChangeSet) -> Vec<String> {
        cs.removed
            .iter()
            .cloned()
            .chain(cs.renamed.iter().map(|(old, _)| old.clone()))
            .collect()
    }

    fn full_scan(&self, reason: &str, watcher: &mut Option<WatchHandle>) {
        let restored = self.rd().graph.generation > 0;
        self.set_busy(if restored { Freshness::Updating } else { Freshness::Indexing });
        if !self.root_readable() {
            self.note("error", format!("workspace root is unavailable ({reason}); keeping last known map"));
            {
                let mut s = self.wr();
                s.busy = false;
                s.freshness = Freshness::Error;
            }
            self.emit_status();
            return;
        }
        let ignore = self.rd().ignore.clone();
        let res = wonder_scan::scan_with_cancel(&self.root, "", true, &|_| false, &ignore, |_| {}, || self.cancelled());
        if res.cancelled || self.cancelled() {
            {
                let mut s = self.wr();
                s.busy = false;
                s.freshness = if s.watcher_error.is_some() { Freshness::WatcherDegraded } else { Freshness::UpToDate };
            }
            return;
        }
        let diags = res.diagnostics.clone();
        let (code_cands, code_keep, code_oversized) = Self::code_scan(res.entries.iter());
        let cs = {
            let mut s = self.wr();
            let cs = s.graph.reconcile(Scope::Full, res.entries);
            s.excluded_seen = res.excluded;
            cs
        };
        let mut removed = Self::removed_rels(&cs);
        removed.extend(code_oversized.iter().cloned());
        self.sync_code(code_cands, &removed, &cs.renamed, Some(code_keep), true, &code_oversized);
        self.push_diags(diags);
        self.note("info", format!("full scan ({reason}): +{} −{} ↔{}", cs.added.len(), cs.removed.len(), cs.renamed.len()));
        self.finish(watcher);
        if !self.cancelled() {
            self.emit_graph(cs, true);
        }
    }

    fn handle_dirty(&self, paths: Vec<PathBuf>, watcher: &mut Option<WatchHandle>) {
        if self.cancelled() {
            return;
        }
        let mut scopes: HashSet<String> = HashSet::new();
        let mut config_changed = false;
        let mut project_config_changed = false;
        let ignore = self.rd().ignore.clone();
        for p in paths {
            let Ok(rel_p) = p.strip_prefix(&self.root) else { continue };
            let rel = norm_rel(rel_p);
            if matches!(rel.as_str(), ".gitignore" | ".mapignore") {
                config_changed = true;
                continue;
            }
            if is_project_config(&rel) {
                project_config_changed = true;
                continue;
            }
            let parent = parent_rel(&rel).unwrap_or("").to_string();
            if !parent.is_empty() && !ignore.decide(&parent, true).included {
                continue; // inside an excluded tree
            }
            scopes.insert(parent);
        }
        if config_changed {
            if project_config_changed {
                self.reload_project_config();
            }
            let fresh = Arc::new(IgnoreEngine::load(&self.root, self.cfg.clone()));
            self.wr().ignore = fresh;
            self.note("info", "ignore rules changed; rescanning");
            self.full_scan("ignore rules changed", watcher);
            return;
        }
        if project_config_changed {
            self.reload_project_config();
        }
        if scopes.is_empty() {
            return;
        }
        self.set_busy(Freshness::Updating);
        let (known, ignore): (HashSet<String>, _) = {
            let s = self.rd();
            (s.graph.dir_paths().into_iter().collect(), s.ignore.clone())
        };
        let mut merged: HashMap<String, Entry> = HashMap::new();
        let mut diags = vec![];
        let mut scope_vec: Vec<String> = vec![];
        for sc in scopes {
            let abs = if sc.is_empty() { self.root.clone() } else { self.root.join(&sc) };
            if !abs.is_dir() {
                // The directory itself is gone; its own parent will be (or was) reconciled.
                scope_vec.push(sc);
                continue;
            }
            let res = wonder_scan::scan_with_cancel(&self.root, &sc, false, &|p| known.contains(p), &ignore, |_| {}, || self.cancelled());
            if res.cancelled || self.cancelled() {
                {
                    let mut s = self.wr();
                    s.busy = false;
                    s.freshness = if s.watcher_error.is_some() { Freshness::WatcherDegraded } else { Freshness::UpToDate };
                }
                return;
            }
            diags.extend(res.diagnostics);
            for e in res.entries {
                merged.insert(e.rel.clone(), e);
            }
            scope_vec.push(sc);
        }
        let (code_cands, _, code_oversized) = Self::code_scan(merged.values());
        let cs = {
            let mut s = self.wr();
            s.graph.reconcile(Scope::Dirs(&scope_vec), merged.into_values().collect())
        };
        let mut removed = Self::removed_rels(&cs);
        removed.extend(code_oversized.iter().cloned());
        let file_set_changed = !cs.added.is_empty() || !removed.is_empty();
        self.sync_code(code_cands, &removed, &cs.renamed, None, file_set_changed, &code_oversized);
        self.push_diags(diags);
        self.finish(watcher);
        if !self.cancelled() {
            self.emit_graph(cs, false);
        }
    }

    fn sleep_cooperative(&self, duration: Duration) {
        let end = std::time::Instant::now() + duration;
        while std::time::Instant::now() < end && !self.cancelled() {
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn run(&self, rx: mpsc::Receiver<Cmd>, sink: impl Fn(WatchMsg) + Send + 'static) {
        let mut watcher = match WatchHandle::start(sink) {
            Ok(w) => Some(w),
            Err(e) => {
                self.note("error", format!("watcher failed to start: {e}"));
                None
            }
        };
        self.full_scan("startup", &mut watcher);
        loop {
            if self.cancelled() {
                break;
            }
            if self.overflow.swap(false, Ordering::SeqCst) {
                self.note("warn", "internal event queue overflowed");
                self.full_scan("event overflow", &mut watcher);
                continue;
            }
            match rx.recv_timeout(Duration::from_secs(PERIODIC_SECS)) {
                Ok(Cmd::Dirty(p)) => self.handle_dirty(p, &mut watcher),
                Ok(Cmd::Rescan(r)) => self.full_scan(&r, &mut watcher),
                Ok(Cmd::WatcherFailed(e)) => {
                    self.note("error", format!("watcher: {e}"));
                    {
                        let mut s = self.wr();
                        s.freshness = Freshness::ReconciliationRequired;
                    }
                    self.emit_status();
                    // Coalesce a burst of failures, then repair with a full scan.
                    self.sleep_cooperative(Duration::from_millis(RESCAN_BACKOFF_MS));
                    if self.cancelled() {
                        break;
                    }
                    while rx.try_recv().is_ok() {}
                    self.full_scan("recovery after watcher failure", &mut watcher);
                }
                Ok(Cmd::Shutdown) => break,
                Err(RecvTimeoutError::Timeout) => self.full_scan("periodic reconciliation", &mut watcher),
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    }
}

/// Basenames of project configuration files that feed `ModuleResolver`
/// (tsconfig paths, package.json exports, Cargo workspace members) and the
/// language servers. A change triggers targeted re-resolution — no restart.
fn is_project_config(rel: &str) -> bool {
    let base = rel.rsplit('/').next().unwrap_or(rel);
    base == "package.json"
        || base == "Cargo.toml"
        || base == "jsconfig.json"
        || base == "tsconfig.json"
        || (base.starts_with("tsconfig.") && base.ends_with(".json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Mutex;

    fn wait_for(e: &Engine, f: impl Fn(&Graph) -> bool) -> bool {
        for _ in 0..200 {
            if f(&e.state().graph) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn fixture() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for p in ["app/api", "node_modules/x", ".next", ".git"] {
            fs::create_dir_all(d.path().join(p)).unwrap();
        }
        fs::write(d.path().join("app/page.tsx"), "x").unwrap();
        fs::write(d.path().join("node_modules/x/i.js"), "x").unwrap();
        d
    }

    #[test]
    fn initial_scan_excludes_defaults_and_writes_nothing_into_project() {
        let d = fixture();
        let before: Vec<_> = fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        let s = e.state();
        assert!(s.graph.by_rel("app/page.tsx").is_some());
        assert!(s.graph.by_rel("node_modules").is_none());
        assert!(s.graph.by_rel(".next").is_none());
        assert!(s.graph.by_rel(".git").is_none());
        drop(s);
        let mut after: Vec<_> = fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        let mut before = before;
        before.sort();
        after.sort();
        assert_eq!(before, after, "project must be untouched");
    }

    #[test]
    fn live_create_rename_delete() {
        let d = fixture();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));

        fs::create_dir_all(d.path().join("app/new")).unwrap();
        fs::write(d.path().join("app/new/a.ts"), "1").unwrap();
        assert!(wait_for(&e, |g| g.by_rel("app/new/a.ts").is_some()), "create not seen");
        let id = e.state().graph.by_rel("app/new/a.ts").unwrap().id;

        fs::rename(d.path().join("app/new"), d.path().join("app/renamed")).unwrap();
        assert!(wait_for(&e, |g| g.by_rel("app/renamed/a.ts").is_some() && g.by_rel("app/new").is_none()), "rename not seen");
        assert_eq!(e.state().graph.by_rel("app/renamed/a.ts").unwrap().id, id, "identity kept through rename");

        fs::remove_dir_all(d.path().join("app/renamed")).unwrap();
        assert!(wait_for(&e, |g| g.by_rel("app/renamed").is_none() && g.by_rel("app/renamed/a.ts").is_none()), "delete not seen");
    }

    #[test]
    fn mapignore_edit_takes_effect() {
        let d = fixture();
        fs::create_dir_all(d.path().join("docs")).unwrap();
        fs::write(d.path().join("docs/a.md"), "x").unwrap();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        assert!(e.state().graph.by_rel("docs/a.md").is_some());
        fs::write(d.path().join(".mapignore"), "docs/\n").unwrap();
        assert!(wait_for(&e, |g| g.by_rel("docs/a.md").is_none()));
        let why = e.explain("docs/a.md");
        assert!(!why.included && why.layer == ".mapignore");
    }

    #[test]
    fn restart_restores_from_cache_then_verifies() {
        let d = fixture();
        {
            let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
            assert!(e.wait_idle(Duration::from_secs(10)));
        }
        fs::write(d.path().join("while_closed.txt"), "x").unwrap();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.state().restored_from_cache);
        assert!(wait_for(&e, |g| g.by_rel("while_closed.txt").is_some()), "verification scan must catch offline changes");
        let _ = fs::remove_file(wonder_graph::cache_file_for(&d.path().canonicalize().unwrap()));
    }

    #[test]
    fn manual_rescan_repairs_missed_events() {
        let d = fixture();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        fs::write(d.path().join("quiet.txt"), "x").unwrap();
        e.rescan();
        assert!(wait_for(&e, |g| g.by_rel("quiet.txt").is_some()));
    }

    #[test]
    fn emits_graph_and_status_events() {
        let d = fixture();
        let seen: Arc<Mutex<Vec<EngineEvent>>> = Arc::default();
        let sink = seen.clone();
        let listener: EngineListener = Arc::new(move |ev| sink.lock().unwrap().push(ev));
        let e = Engine::open_with_listener(d.path(), IgnoreConfig::default(), listener).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        for _ in 0..100 {
            if seen.lock().unwrap().iter().any(|ev| matches!(ev, EngineEvent::GraphChanged { .. })) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let events = seen.lock().unwrap();
        assert!(events.iter().any(|ev| matches!(ev, EngineEvent::StatusChanged(s) if !s.busy)));
        assert!(events.iter().any(|ev| matches!(ev, EngineEvent::GraphChanged { reset: true, .. })));
    }

    #[test]
    fn close_is_prompt_and_worker_reports_not_alive() {
        let d = fixture();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        assert!(e.is_worker_alive());
        let start = std::time::Instant::now();
        drop(e);
        assert!(start.elapsed() < Duration::from_secs(3), "shutdown should interrupt waiting loop");
    }
}
