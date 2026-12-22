//! Headless application service: path validation, graph/tree/search queries, safe file previews,
//! ignore explanations, exclusions, diagnostics and explicit export snapshots.
//!
//! This crate has no transport and never writes into the workspace. The stdio daemon (and the
//! legacy HTTP adapter) call these methods, so query and security logic has a single owner.

use serde::Serialize;
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use wonder_code::semantic::{SemanticAnswer, SemanticQueryKind, SemanticStatus};
use wonder_code::{
    CodeInfo, CodeStats, FileImpact, ResolutionDiagnostics, SymbolImpact, SymbolUsage,
    MAX_EDGES, MAX_IMPACT_DEPTH,
};
use wonder_core::*;
use wonder_engine::{Engine, Status};
use wonder_git;
use wonder_accounts;
use wonder_graph::VIEW_NODE_BUDGET;
use wonder_ignore::Decision;

pub const FILE_PREVIEW_KB: usize = 172;
pub const EXPORT_NAME: &str = "wonder-map.json";
pub const EXPORT_FORMAT: &str = "wonder-dev-graph";
pub const EXPORT_SCHEMA: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceErrorKind {
    PathInvalid,
    NodeNotFound,
    ExcludedFromMap,
    FileNotFound,
    NotRegularFile,
    TooLarge,
    EngineUnavailable,
}

#[derive(Debug, Clone)]
pub struct ServiceError {
    pub kind: ServiceErrorKind,
    pub message: String,
    pub details: Option<serde_json::Value>,
}

impl ServiceError {
    fn new(kind: ServiceErrorKind, message: impl Into<String>) -> Self {
        ServiceError { kind, message: message.into(), details: None }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeDto {
    pub id: String,
    pub kind: NodeKind,
    pub rel_path: String,
    pub name: String,
    pub parent: Option<String>,
    pub ext: Option<String>,
    pub size: u64,
    pub modified: Option<u64>,
    pub last_seen_gen: u64,
    pub metadata_version: u32,
    pub seed: u32,
}

impl From<&Node> for NodeDto {
    fn from(n: &Node) -> Self {
        NodeDto {
            id: n.id.to_string(),
            kind: n.kind,
            rel_path: n.rel_path.clone(),
            name: n.name.clone(),
            parent: n.parent.map(|p| p.to_string()),
            ext: n.ext.clone(),
            size: n.size,
            modified: n.modified,
            last_seen_gen: n.last_seen_gen,
            metadata_version: n.metadata_version,
            seed: n.seed,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeDto {
    pub from: String,
    pub to: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphViewDto {
    pub ipc_version: u32,
    pub generation: u64,
    pub focus: String,
    pub nodes: Vec<NodeDto>,
    pub edges: Vec<EdgeDto>,
    pub child_counts: BTreeMap<String, u32>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildDto {
    pub id: String,
    pub name: String,
    pub rel: String,
    pub kind: NodeKind,
    pub children: u32,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeDto {
    pub path: String,
    pub children: Vec<ChildDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitDto {
    pub id: String,
    pub name: String,
    pub rel: String,
    pub kind: NodeKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDto {
    pub hits: Vec<SearchHitDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionDto {
    pub included: bool,
    pub layer: String,
    pub detail: String,
}

impl From<Decision> for DecisionDto {
    fn from(d: Decision) -> Self {
        DecisionDto { included: d.included, layer: d.layer.to_string(), detail: d.detail }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeResultDto {
    pub node: NodeDto,
    pub child_count: u32,
    pub decision: DecisionDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainDto {
    pub path: String,
    pub decision: DecisionDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewDto {
    pub path: String,
    pub size: u64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSetDto {
    pub generation: u64,
    pub at_ms: u64,
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub renamed: Vec<(String, String)>,
}

impl From<&ChangeSet> for ChangeSetDto {
    fn from(c: &ChangeSet) -> Self {
        ChangeSetDto {
            generation: c.generation,
            at_ms: c.at_ms,
            added: c.added.clone(),
            removed: c.removed.clone(),
            renamed: c.renamed.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangesDto {
    pub changes: Vec<ChangeSetDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticDto {
    pub at_ms: u64,
    pub level: String,
    pub message: String,
}

impl From<&Diagnostic> for DiagnosticDto {
    fn from(d: &Diagnostic) -> Self {
        DiagnosticDto { at_ms: d.at_ms, level: d.level.clone(), message: d.message.clone() }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsDto {
    pub diagnostics: Vec<DiagnosticDto>,
    pub watcher_error: Option<String>,
    pub engine_error: Option<String>,
    pub freshness: Freshness,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExclusionsDto {
    pub builtin_rev: u32,
    pub hard: Vec<&'static str>,
    pub soft: &'static [&'static str],
    pub mapignore: bool,
    pub gitignore: bool,
    pub respect_gitignore: bool,
    pub excluded_seen: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFileDto {
    pub name: &'static str,
    pub bytes: u64,
    pub nodes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreviewDto {
    pub files: Vec<ExportFileDto>,
    pub writes_into_project: bool,
    pub note: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportNodeDto {
    pub path: String,
    pub kind: NodeKind,
    pub size: u64,
    pub modified: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSnapshotDto {
    pub format: &'static str,
    pub schema: u32,
    pub exported_at_ms: u64,
    pub root_name: String,
    pub generation: u64,
    pub nodes: Vec<ExportNodeDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RescanDto {
    pub accepted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEdgeDto {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeEdgesDto {
    pub edges: Vec<CodeEdgeDto>,
    /// True when the edge list hit the protocol cap and was truncated.
    pub truncated: bool,
}

/// Result of `code.usages`: candidate references to a symbol, each tagged with
/// how it was resolved (`via`) and whether the match is name-level only
/// (`estimated`). Not a semantic guarantee.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeUsagesDto {
    pub path: String,
    pub name: String,
    pub usages: Vec<SymbolUsage>,
    /// Total matches found before the per-query cap.
    pub total: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusDto {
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

impl From<&Status> for StatusDto {
    fn from(s: &Status) -> Self {
        StatusDto {
            ipc_version: s.ipc_version,
            root_name: s.root_name.clone(),
            freshness: s.freshness,
            generation: s.generation,
            nodes: s.nodes,
            edges: s.edges,
            excluded_seen: s.excluded_seen,
            watched_dirs: s.watched_dirs,
            watcher_error: s.watcher_error.clone(),
            engine_error: s.engine_error.clone(),
            last_reconcile_ms: s.last_reconcile_ms,
            restored_from_cache: s.restored_from_cache,
            busy: s.busy,
        }
    }
}

/// Validate a client-supplied relative path: no traversal, no absolute/prefix/root components,
/// no NUL, normalised and `/`-separated. `""` denotes the workspace root.
pub fn clean_rel(rel: &str) -> Option<String> {
    if rel.contains('\0') {
        return None;
    }
    let p = Path::new(rel);
    let mut parts = vec![];
    for c in p.components() {
        match c {
            Component::Normal(s) => parts.push(s.to_str()?.to_string()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(parts.join("/"))
}

/// Resolve to a real path guaranteed to stay inside the (already canonical) workspace root.
/// Canonicalisation defeats symlink escapes: links pointing outside resolve to an outside path.
pub fn safe_abs(root: &Path, rel: &str) -> Option<PathBuf> {
    let joined = root.join(rel);
    let real = joined.canonicalize().ok()?;
    real.starts_with(root).then_some(real)
}

fn path_invalid(message: impl Into<String>) -> ServiceError {
    ServiceError::new(ServiceErrorKind::PathInvalid, message)
}

pub struct WonderService {
    engine: Engine,
    git_repo: Option<wonder_git::GitRepo>,
    accounts: wonder_accounts::AccountManager,
}

impl WonderService {
    pub fn new(engine: Engine) -> Self {
        WonderService {
            engine,
            git_repo: None,
            accounts: wonder_accounts::AccountManager::open().unwrap_or_default(),
        }
    }

    pub fn engine(&self) -> &Engine {
        &self.engine
    }

    pub fn into_engine(self) -> Engine {
        self.engine
    }

    pub fn root(&self) -> PathBuf {
        self.engine.root().to_path_buf()
    }

    pub fn status(&self) -> Status {
        self.engine.status()
    }

    pub fn status_dto(&self) -> StatusDto {
        StatusDto::from(&self.engine.status())
    }

    fn rel_or_err(rel: &str) -> Result<String, ServiceError> {
        clean_rel(rel).ok_or_else(|| {
            let mut e = path_invalid("path must be a normalised relative path inside the workspace");
            e.details = Some(serde_json::json!({ "path": rel }));
            e
        })
    }

    pub fn graph_view(&self, focus: &str, depth: u32, hidden: bool) -> Result<GraphViewDto, ServiceError> {
        let focus = Self::rel_or_err(focus)?;
        // depth 0 means "all depths": no nesting cap, however deep the project is.
        let depth = if depth == 0 { usize::MAX } else { depth as usize };
        let s = self.engine.state();
        let Some(v) = s.graph.view_with_budget(&focus, depth, hidden, VIEW_NODE_BUDGET) else {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "no such node in the map");
            e.details = Some(serde_json::json!({ "path": focus }));
            return Err(e);
        };
        let mut child_counts = BTreeMap::new();
        for n in &v.nodes {
            if n.kind != NodeKind::Virtual {
                child_counts.insert(n.id.to_string(), s.graph.child_count(n.id).min(u32::MAX as usize) as u32);
            }
        }
        Ok(GraphViewDto {
            ipc_version: IPC_VERSION,
            generation: s.graph.generation,
            focus: v.focus.to_string(),
            nodes: v.nodes.iter().map(NodeDto::from).collect(),
            edges: v.edges.iter().map(|e| EdgeDto { from: e.from.to_string(), to: e.to.to_string(), kind: e.kind.clone() }).collect(),
            child_counts,
            truncated: v.truncated,
        })
    }

    pub fn tree_list(&self, path: &str) -> Result<TreeDto, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let s = self.engine.state();
        let Some(n) = s.graph.by_rel(&rel) else {
            return Err(ServiceError::new(ServiceErrorKind::NodeNotFound, "no such node in the map"));
        };
        let children = s
            .graph
            .children(n.id)
            .into_iter()
            .map(|k| ChildDto {
                id: k.id.to_string(),
                name: k.name.clone(),
                rel: k.rel_path.clone(),
                kind: k.kind,
                children: s.graph.child_count(k.id).min(u32::MAX as usize) as u32,
                size: k.size,
            })
            .collect();
        Ok(TreeDto { path: rel, children })
    }

    pub fn search(&self, query: &str) -> SearchDto {
        let s = self.engine.state();
        let hits = s
            .graph
            .search(query)
            .into_iter()
            .map(|n| SearchHitDto { id: n.id.to_string(), name: n.name.clone(), rel: n.rel_path.clone(), kind: n.kind })
            .collect();
        SearchDto { hits }
    }

    pub fn node_get(&self, path: &str) -> Result<NodeResultDto, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let s = self.engine.state();
        let Some(n) = s.graph.by_rel(&rel) else {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map (it may have been deleted; the map reconciles automatically)");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        };
        let is_dir = matches!(n.kind, NodeKind::Directory | NodeKind::Workspace);
        let decision = s.ignore.decide(&rel, is_dir);
        Ok(NodeResultDto {
            node: NodeDto::from(n),
            child_count: s.graph.child_count(n.id).min(u32::MAX as usize) as u32,
            decision: decision.into(),
        })
    }

    pub fn explain(&self, path: &str) -> Result<ExplainDto, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let decision = self.engine.explain(&rel);
        Ok(ExplainDto { path: rel, decision: decision.into() })
    }

    pub fn file_preview(&self, path: &str) -> Result<PreviewDto, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let decision = self.engine.explain(&rel);
        if !decision.included {
            let mut e = ServiceError::new(ServiceErrorKind::ExcludedFromMap, format!("excluded from the map ({}): {}", decision.layer, decision.detail));
            e.details = Some(serde_json::json!({ "path": rel, "layer": decision.layer, "detail": decision.detail }));
            return Err(e);
        }
        let root = self.engine.root().to_path_buf();
        let Some(abs) = safe_abs(&root, &rel) else {
            let mut e = ServiceError::new(ServiceErrorKind::FileNotFound, "file not found or outside the workspace");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        };
        let Ok(md) = std::fs::metadata(&abs) else {
            return Err(ServiceError::new(ServiceErrorKind::FileNotFound, "file not found"));
        };
        if !md.is_file() {
            return Err(ServiceError::new(ServiceErrorKind::NotRegularFile, "not a regular file"));
        }
        let cap = FILE_PREVIEW_KB * 1024;
        let mut buf = Vec::new();
        if std::fs::File::open(&abs).and_then(|f| f.take(cap as u64).read_to_end(&mut buf)).is_err() {
            return Err(ServiceError::new(ServiceErrorKind::FileNotFound, "cannot read file"));
        }
        let truncated = md.len() > cap as u64;
        match String::from_utf8(buf) {
            Ok(text) => Ok(PreviewDto { path: rel, size: md.len(), truncated, binary: None, text: Some(text) }),
            Err(_) => Ok(PreviewDto { path: rel, size: md.len(), truncated, binary: Some(true), text: None }),
        }
    }

    pub fn changes_list(&self, limit: u32) -> ChangesDto {
        let limit = (limit as usize).clamp(1, 50);
        let s = self.engine.state();
        ChangesDto { changes: s.graph.ring.iter().rev().take(limit).map(ChangeSetDto::from).collect() }
    }

    pub fn diagnostics_list(&self, limit: u32) -> DiagnosticsDto {
        let limit = (limit as usize).clamp(1, 100);
        let s = self.engine.state();
        DiagnosticsDto {
            diagnostics: s.diagnostics.iter().rev().take(limit).map(DiagnosticDto::from).collect(),
            watcher_error: s.watcher_error.clone(),
            engine_error: s.worker_error.clone(),
            freshness: s.freshness,
        }
    }

    pub fn exclusions(&self) -> ExclusionsDto {
        let root = self.engine.root();
        let has = |f: &str| root.join(f).is_file();
        ExclusionsDto {
            builtin_rev: wonder_ignore::BUILTIN_REV,
            hard: vec![".git"],
            soft: wonder_ignore::SOFT_BUILTIN,
            mapignore: has(".mapignore"),
            gitignore: has(".gitignore"),
            respect_gitignore: self.engine.state().ignore.respects_gitignore(),
            excluded_seen: self.engine.state().excluded_seen,
        }
    }

    /// Complete snapshot of the graph as currently known. Pure read: nothing is written.
    pub fn export_snapshot(&self) -> ExportSnapshotDto {
        let s = self.engine.state();
        let nodes = s
            .graph
            .all_nodes()
            .into_iter()
            .map(|n| ExportNodeDto { path: n.rel_path.clone(), kind: n.kind, size: n.size, modified: n.modified })
            .collect();
        ExportSnapshotDto {
            format: EXPORT_FORMAT,
            schema: EXPORT_SCHEMA,
            exported_at_ms: now_ms(),
            root_name: s.graph.root_name.clone(),
            generation: s.graph.generation,
            nodes,
        }
    }

    pub fn export_preview(&self) -> ExportPreviewDto {
        let snapshot = self.export_snapshot();
        let bytes = serde_json::to_vec(&snapshot).map(|v| v.len() as u64).unwrap_or(0);
        ExportPreviewDto {
            files: vec![ExportFileDto { name: EXPORT_NAME, bytes, nodes: snapshot.nodes.len() }],
            writes_into_project: false,
            note: "Export is written to a file location you choose; nothing is written into the project. Committing or pushing it is your decision.",
        }
    }

    pub fn export_snapshot_json(&self) -> serde_json::Value {
        serde_json::to_value(self.export_snapshot()).unwrap_or_else(|_| serde_json::json!({}))
    }

    pub fn rescan(&self) -> Result<RescanDto, ServiceError> {
        if !self.engine.is_worker_alive() {
            return Err(ServiceError::new(ServiceErrorKind::EngineUnavailable, "engine worker is not running"));
        }
        let accepted = self.engine.rescan();
        Ok(RescanDto { accepted })
    }

    /// Imports/exports/symbols/dependents for one file. The file must exist in
    /// the map; unsupported languages return empty facts with any dependents.
    pub fn code_info(&self, path: &str) -> Result<CodeInfo, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let s = self.engine.state();
        let Some(n) = s.graph.by_rel(&rel) else {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        };
        if n.kind != NodeKind::File {
            return Err(ServiceError::new(ServiceErrorKind::NotRegularFile, "not a file"));
        }
        Ok(s.code.info(&rel))
    }

    /// Find usages of symbol `name` in file `path`. Returns candidates with a
    /// `via` classification; `estimated` marks name-level (namespace/star)
    /// matches that are not binding-resolved.
    pub fn code_usages(&self, path: &str, name: &str) -> Result<CodeUsagesDto, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let name = name.trim();
        if name.is_empty() || name.len() > 128 {
            return Err(ServiceError::new(ServiceErrorKind::PathInvalid, "invalid symbol name"));
        }
        let s = self.engine.state();
        if s.graph.by_rel(&rel).is_none() {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        }
        match s.code.find_usages(&rel, name) {
            Some((usages, total)) => {
                let truncated = total > usages.len();
                Ok(CodeUsagesDto {
                    path: rel,
                    name: name.to_string(),
                    usages,
                    total,
                    truncated,
                })
            }
            None => Ok(CodeUsagesDto {
                path: rel,
                name: name.to_string(),
                usages: vec![],
                total: 0,
                truncated: false,
            }),
        }
    }

    /// Bounded file-impact traversal. `direction`: `"dependents"` (files that
    /// import `path`, default) or `"dependencies"` (files `path` imports).
    /// Returns `None`-mapped empty result for unknown files.
    pub fn code_file_impact(
        &self,
        path: &str,
        direction: &str,
        depth: u32,
        limit: u32,
    ) -> Result<FileImpact, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let direction = match direction {
            "" | "dependents" => "dependents",
            "dependencies" => "dependencies",
            _ => {
                return Err(ServiceError::new(
                    ServiceErrorKind::PathInvalid,
                    "direction must be 'dependents' or 'dependencies'",
                ))
            }
        };
        let s = self.engine.state();
        if s.graph.by_rel(&rel).is_none() {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        }
        Ok(s
            .code
            .file_impact(&rel, direction, depth.clamp(1, MAX_IMPACT_DEPTH), limit.clamp(1, 1000) as usize)
            .unwrap_or(FileImpact {
                root: rel,
                direction: direction.to_string(),
                items: vec![],
                total: 0,
                truncated: false,
                max_depth_reached: 0,
            }))
    }

    /// Bounded symbol-impact traversal. `direction`: `"dependents"` (usages
    /// of the symbol and, transitively, usages of affected enclosing
    /// symbols) or `"dependencies"` (symbols the definition references).
    pub fn code_symbol_impact(
        &self,
        path: &str,
        name: &str,
        direction: &str,
        depth: u32,
        limit: u32,
    ) -> Result<SymbolImpact, ServiceError> {
        let rel = Self::rel_or_err(path)?;
        let name = name.trim();
        if name.is_empty() || name.len() > 128 {
            return Err(ServiceError::new(ServiceErrorKind::PathInvalid, "invalid symbol name"));
        }
        let direction = match direction {
            "" | "dependents" => "dependents",
            "dependencies" => "dependencies",
            _ => {
                return Err(ServiceError::new(
                    ServiceErrorKind::PathInvalid,
                    "direction must be 'dependents' or 'dependencies'",
                ))
            }
        };
        let s = self.engine.state();
        if s.graph.by_rel(&rel).is_none() {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map");
            e.details = Some(serde_json::json!({ "path": rel }));
            return Err(e);
        }
        Ok(s
            .code
            .symbol_impact(&rel, name, direction, depth.clamp(1, MAX_IMPACT_DEPTH), limit.clamp(1, 1000) as usize)
            .unwrap_or(SymbolImpact {
                root: rel,
                name: name.to_string(),
                direction: direction.to_string(),
                items: vec![],
                total: 0,
                truncated: false,
                expansions: 0,
            }))
    }

    /// All resolved file→file dependency edges in the workspace.
    pub fn code_edges(&self) -> CodeEdgesDto {
        let s = self.engine.state();
        let edges = s.code.edges();
        let truncated = edges.len() >= MAX_EDGES;
        CodeEdgesDto {
            edges: edges
                .into_iter()
                .map(|(from, to)| CodeEdgeDto { from, to })
                .collect(),
            truncated,
        }
    }

    /// Aggregate code-index counters for status display.
    pub fn code_stats(&self) -> CodeStats {
        self.engine.state().code.stats()
    }

    /// Project-aware resolution setup: active features (tsconfig paths, package
    /// exports, Cargo workspace members) plus best-effort counters for specifiers
    /// resolved through each mechanism and local specifiers still unresolved.
    pub fn resolution_diagnostics(&self) -> ResolutionDiagnostics {
        self.engine.state().resolver.diagnostics()
    }

    // ---------------------------------------------------------------------------
    // Semantic intelligence (language-server backends)
    // ---------------------------------------------------------------------------

    /// Aggregate language-server backend status for this root.
    pub fn semantic_status(&self) -> SemanticStatus {
        self.engine.lsp().status()
    }

    /// Answer a semantic query (`definition` | `references` | `hover` |
    /// `calls`) at `path`:`line` for `name`. When `name` is empty the symbol
    /// whose declaration range covers `line` is used. Returns an honest
    /// `unavailable`/`unresolved` answer when no backend can serve the file.
    pub fn semantic_query(
        &self,
        kind: &str,
        path: &str,
        line: u32,
        name: Option<&str>,
    ) -> Result<SemanticAnswer, ServiceError> {
        let kind = match kind {
            "definition" => SemanticQueryKind::Definition,
            "references" => SemanticQueryKind::References,
            "hover" => SemanticQueryKind::Hover,
            "calls" => SemanticQueryKind::Calls,
            _ => {
                return Err(ServiceError::new(
                    ServiceErrorKind::PathInvalid,
                    "kind must be definition|references|hover|calls",
                ))
            }
        };
        let rel = Self::rel_or_err(path)?;
        {
            let s = self.engine.state();
            match s.graph.by_rel(&rel) {
                Some(n) if n.kind == NodeKind::File => {}
                Some(_) => return Err(ServiceError::new(ServiceErrorKind::NotRegularFile, "not a file")),
                None => {
                    let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "node not in the map");
                    e.details = Some(serde_json::json!({ "path": rel }));
                    return Err(e);
                }
            }
        }
        if line == 0 || line > 1_000_000 {
            return Err(ServiceError::new(ServiceErrorKind::PathInvalid, "invalid line"));
        }
        let name_owned: Option<String> = match name.map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) if n.len() <= 128 => Some(n.to_string()),
            Some(_) => {
                return Err(ServiceError::new(ServiceErrorKind::PathInvalid, "invalid symbol name"))
            }
            None => {
                // Derive the innermost symbol whose declaration covers `line`.
                let s = self.engine.state();
                s.code
                    .info(&rel)
                    .symbols
                    .iter()
                    .filter(|sym| line >= sym.line && line <= sym.end_line.max(sym.line))
                    .min_by_key(|sym| sym.end_line.saturating_sub(sym.line))
                    .map(|sym| sym.name.clone())
            }
        };
        let lsp = self.engine.lsp();
        Ok(lsp
            .query(kind, &rel, line, name_owned.as_deref())
            .unwrap_or_else(|| SemanticAnswer::unavailable("none", "no semantic backend for this language")))
    }

    // ---------------------------------------------------------------------------
    // Git intelligence
    // ---------------------------------------------------------------------------

    /// Check whether Git is available and return version info.
    pub fn git_availability(&self) -> GitAvailabilityDto {
        let avail = wonder_git::probe_availability();
        GitAvailabilityDto {
            available: avail.available,
            reason: avail.reason,
            version: avail.version,
        }
    }

    /// Discover the Git repository for this service's workspace root and
    /// cache it for subsequent queries.
    fn git_repo(&mut self) -> Option<&wonder_git::GitRepo> {
        if self.git_repo.is_none() {
            let root = self.engine.root();
            let opts = wonder_git::DiscoverOptions::default();
            if let Some(repo) = wonder_git::GitRepo::discover(root, &opts) {
                self.git_repo = Some(repo);
            }
        }
        self.git_repo.as_ref()
    }

    /// Working-tree status for this service's workspace root.
    pub fn git_status(&mut self, include_untracked: bool, limit: u32) -> Result<GitStatusDto, ServiceError> {
        let repo = self.git_repo().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, "no Git repository found for this workspace root")
        })?;
        let options = wonder_git::StatusOptions {
            include_untracked,
            include_ignored: false,
            limit: (limit as usize).clamp(1, 500),
        };
        let status = repo.status(&options).map_err(|e| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, format!("git status failed: {e}"))
        })?;
        Ok(GitStatusDto::from(&status, self.engine.root()))
    }

    /// Recent commit history for this repository.
    pub fn git_history(&mut self, limit: u32, max_files_per_commit: u32, path_filter: Option<String>) -> Result<Vec<HistoryEntryDto>, ServiceError> {
        let repo = self.git_repo().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, "no Git repository found for this workspace root")
        })?;
        let options = wonder_git::HistoryOptions {
            limit: (limit as usize).clamp(1, 100),
            max_files_per_commit: (max_files_per_commit as usize).clamp(1, 50),
            path_filter,
        };
        let entries = repo.history(&options).map_err(|e| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, format!("git history failed: {e}"))
        })?;
        Ok(entries.into_iter().map(HistoryEntryDto::from).collect())
    }

    /// Compare two commits and return changed files.
    pub fn git_compare(&mut self, base: String, target: String, limit: u32) -> Result<GitCompareDto, ServiceError> {
        let repo = self.git_repo().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, "no Git repository found for this workspace root")
        })?;
        let options = wonder_git::CompareOptions {
            limit: (limit as usize).clamp(1, 500),
        };
        let compare = repo.compare(&base, &target, &options).map_err(|e| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, format!("git compare failed: {e}"))
        })?;
        Ok(GitCompareDto::from(&compare))
    }

    /// Changed-symbol intelligence: for each changed file, identify the
    /// symbols it defines and the symbols that reference it. Results are
    /// tagged with confidence/provenance.
    pub fn git_changed_symbols(&mut self, include_untracked: bool, limit: u32) -> Result<GitChangedSymbolsDto, ServiceError> {
        let repo = self.git_repo().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, "no Git repository found for this workspace root")
        })?;
        let options = wonder_git::StatusOptions {
            include_untracked,
            include_ignored: false,
            limit: (limit as usize).clamp(1, 200),
        };
        let status = repo.status(&options).map_err(|e| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, format!("git status failed: {e}"))
        })?;

        let s = self.engine.state();
        let mut changed_symbols = Vec::new();

        for change in &status.changes {
            let rel = &change.path;
            // Skip deleted files — their symbols can't be resolved from the current index.
            if change.change_type == wonder_git::ChangeType::Deleted {
                changed_symbols.push(GitChangedSymbolDto {
                    file: rel.clone(),
                    change_type: change.change_type.to_string(),
                    staged: change.staged,
                    unstaged: change.unstaged,
                    untracked: change.untracked,
                    defined: vec![],
                    referenced_by: vec![],
                    exports_changed: false,
                    imports_changed: false,
                    note: Some("file deleted; previous definitions only recoverable from Git history".to_string()),
                });
                continue;
            }

            // Only process source files that exist in the code index.
            let node_exists = s.graph.by_rel(rel).is_some();
            if !node_exists {
                continue;
            }

            // Get code info for this file to identify symbols, imports, exports.
            let info = s.code.info(rel);
            let defined: Vec<String> = info.symbols.iter().filter(|sym| sym.exported).map(|sym| sym.name.clone()).collect();
            let exports_changed = change.change_type == wonder_git::ChangeType::Added
                || change.change_type == wonder_git::ChangeType::Modified;
            let imports_changed = !info.imports.is_empty();

            // Find symbols in other files that reference symbols from this file.
            let mut referenced_by = Vec::new();
            for sym in &defined {
                if let Some((usages, _)) = s.code.find_usages(rel, sym) {
                    let referencing_files: Vec<String> = usages.iter()
                        .filter(|u| u.file.as_str() != rel)
                        .map(|u| u.file.clone())
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect();
                    referenced_by.push(GitReferencedSymbolDto {
                        symbol: sym.clone(),
                        referencing_files,
                    });
                }
            }

            changed_symbols.push(GitChangedSymbolDto {
                file: rel.clone(),
                change_type: change.change_type.to_string(),
                staged: change.staged,
                unstaged: change.unstaged,
                untracked: change.untracked,
                defined,
                referenced_by,
                exports_changed,
                imports_changed,
                note: None,
            });
        }

        let total = changed_symbols.len();
        let truncated = status.changes.len() >= options.limit;
        Ok(GitChangedSymbolsDto {
            repo_root: status.repo_root,
            branch: status.branch,
            head_commit: status.head_commit,
            changed_symbols,
            total,
            truncated,
        })
    }

    /// Change-impact analysis: starting from changed files/symbols, find
    /// all potentially affected files and symbols through the dependency
    /// graph. Reuses the existing bounded, cycle-safe impact traversal.
    pub fn git_change_impact(
        &mut self,
        direction: &str,
        depth: u32,
        limit: u32,
        include_untracked: bool,
    ) -> Result<GitChangeImpactDto, ServiceError> {
        let repo = self.git_repo().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, "no Git repository found for this workspace root")
        })?;
        let options = wonder_git::StatusOptions {
            include_untracked,
            include_ignored: false,
            limit: (limit as usize).clamp(1, 200),
        };
        let status = repo.status(&options).map_err(|e| {
            ServiceError::new(ServiceErrorKind::EngineUnavailable, format!("git status failed: {e}"))
        })?;

        let s = self.engine.state();
        let direction = match direction {
            "" | "dependents" => "dependents",
            "dependencies" => "dependencies",
            _ => {
                return Err(ServiceError::new(
                    ServiceErrorKind::PathInvalid,
                    "direction must be 'dependents' or 'dependencies'",
                ))
            }
        };

        let mut affected_files = Vec::new();
        let mut affected_symbols = Vec::new();
        let mut seen_files = BTreeSet::new();

        // Seed the traversal with changed files.
        for change in &status.changes {
            if change.change_type == wonder_git::ChangeType::Deleted {
                // Deleted files: report the deletion itself as impact.
                affected_files.push(GitAffectedFileDto {
                    file: change.path.clone(),
                    depth: 0,
                    change_type: change.change_type.to_string(),
                    via: "git-change".to_string(),
                    via_spec: String::new(),
                    via_line: 0,
                    path: vec![change.path.clone()],
                    estimated: false,
                });
                seen_files.insert(change.path.clone());
                continue;
            }

            if seen_files.contains(&change.path) {
                continue;
            }
            seen_files.insert(change.path.clone());

            if s.graph.by_rel(&change.path).is_none() {
                continue;
            }

            affected_files.push(GitAffectedFileDto {
                file: change.path.clone(),
                depth: 0,
                change_type: change.change_type.to_string(),
                via: "git-change".to_string(),
                via_spec: String::new(),
                via_line: 0,
                path: vec![change.path.clone()],
                estimated: false,
            });

            // Run bounded impact traversal from each changed file.
            if let Some(impact) = s.code.file_impact(
                &change.path,
                direction,
                depth.clamp(1, wonder_code::MAX_IMPACT_DEPTH),
                limit.clamp(1, 1000) as usize,
            ) {
                for item in &impact.items {
                    if seen_files.contains(&item.file) {
                        continue;
                    }
                    seen_files.insert(item.file.clone());
                    affected_files.push(GitAffectedFileDto {
                        file: item.file.clone(),
                        depth: item.depth,
                        change_type: "impacted".to_string(),
                        via: item.via_kind.clone(),
                        via_spec: item.via_spec.clone(),
                        via_line: item.via_line,
                        path: item.path.clone(),
                        estimated: false,
                    });
                }
            }
        }

        // Symbol-level impact: for each changed file, find its defined symbols
        // and their usages.
        for change in &status.changes {
            if change.change_type == wonder_git::ChangeType::Deleted {
                continue;
            }
            let rel = &change.path;
            let info = s.code.info(rel);
            for sym in &info.symbols {
                if !sym.exported {
                    continue;
                }
                if let Some((usages, total)) = s.code.find_usages(rel, &sym.name) {
                    for usage in &usages {
                        affected_symbols.push(GitAffectedSymbolDto {
                            file: usage.file.clone(),
                            line: usage.line,
                            symbol: sym.name.clone(),
                            change_file: rel.clone(),
                            via: format!("{:?}", usage.via),
                            estimated: usage.estimated,
                            affected_symbol: usage.name.clone(),
                        });
                    }
                    if total > usages.len() {
                        // Truncated: note it.
                        affected_symbols.push(GitAffectedSymbolDto {
                            file: rel.clone(),
                            line: 0,
                            symbol: format!("{}(truncated)", sym.name),
                            change_file: rel.clone(),
                            via: "truncation".to_string(),
                            estimated: true,
                            affected_symbol: sym.name.clone(),
                        });
                    }
                }
            }
        }

        let total_files = affected_files.len();
        let total_symbols = affected_symbols.len();
        Ok(GitChangeImpactDto {
            repo_root: status.repo_root,
            branch: status.branch,
            head_commit: status.head_commit,
            direction: direction.to_string(),
            affected_files,
            affected_symbols,
            total_files,
            total_symbols,
            truncated_files: status.changes.len() >= options.limit,
        })
    }

    // ---------------------------------------------------------------------------
    // Account management
    // ---------------------------------------------------------------------------

    /// List all accounts (tokens excluded).
    pub fn accounts_list(&self) -> Vec<wonder_accounts::AccountSummary> {
        self.accounts.list()
    }

    /// Return the default/current account (tokens excluded).
    pub fn accounts_current(&self) -> Option<wonder_accounts::AccountSummary> {
        self.accounts.current()
    }

    /// Create a new account.
    pub fn accounts_create(
        &mut self,
        params: wonder_accounts::CreateAccountParams,
    ) -> Result<wonder_accounts::AccountSummary, ServiceError> {
        self.accounts
            .create(params)
            .map_err(|e| ServiceError::new(ServiceErrorKind::EngineUnavailable, e.to_string()))
    }

    /// Delete an account and its stored token.
    pub fn accounts_delete(&mut self, account_id: String) -> Result<(), ServiceError> {
        self.accounts
            .delete(&account_id)
            .map_err(|e| ServiceError::new(ServiceErrorKind::EngineUnavailable, e.to_string()))
    }

    /// Set the default account.
    pub fn accounts_set_default(&mut self, account_id: String) -> Result<(), ServiceError> {
        self.accounts
            .set_default(&account_id)
            .map_err(|e| ServiceError::new(ServiceErrorKind::EngineUnavailable, e.to_string()))
    }

    /// Switch to an account: apply git config, change the active gh login and
    /// optionally write per-project push credentials for the workspace.
    pub fn accounts_switch(
        &mut self,
        params: wonder_accounts::SwitchAccountParams,
    ) -> Result<wonder_accounts::SwitchAccountResult, ServiceError> {
        self.accounts
            .switch(&params)
            .map_err(|e| ServiceError::new(ServiceErrorKind::EngineUnavailable, e.to_string()))
    }

    /// Inspect a workspace: commit identity, active gh account and the account
    /// this repo pushes as.
    pub fn accounts_status(&self, workspace_root: String) -> wonder_accounts::RepoAccountStatus {
        self.accounts.inspect(&workspace_root)
    }
}

// ---------------------------------------------------------------------------
// Git DTOs
// ---------------------------------------------------------------------------

/// Git availability information.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAvailabilityDto {
    pub available: bool,
    pub reason: Option<String>,
    pub version: Option<String>,
}

/// Git change type as a string for serialization.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeDto {
    pub path: String,
    pub old_path: Option<String>,
    pub change_type: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
    pub ignored: bool,
}

/// Git status for a workspace root.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusDto {
    pub repo_root: String,
    pub workspace_rel: String,
    pub branch: Option<String>,
    pub detached_head: bool,
    pub head_commit: Option<String>,
    pub dirty: bool,
    pub changes: Vec<GitChangeDto>,
    pub staged_count: usize,
    pub unstaged_count: usize,
    pub untracked_count: usize,
    pub conflicted_count: usize,
}

impl GitStatusDto {
    fn from(status: &wonder_git::GitStatus, workspace_root: &Path) -> Self {
        GitStatusDto {
            repo_root: status.repo_root.clone(),
            workspace_rel: wonder_git::repo_workspace_rel(workspace_root, Path::new(&status.repo_root)),
            branch: status.branch.clone(),
            detached_head: status.detached_head,
            head_commit: status.head_commit.clone(),
            dirty: status.dirty,
            changes: status.changes.iter().map(|c| GitChangeDto {
                path: c.path.clone(),
                old_path: c.old_path.clone(),
                change_type: c.change_type.to_string(),
                staged: c.staged,
                unstaged: c.unstaged,
                untracked: c.untracked,
                conflicted: c.conflicted,
                ignored: c.ignored,
            }).collect(),
            staged_count: status.staged_count,
            unstaged_count: status.unstaged_count,
            untracked_count: status.untracked_count,
            conflicted_count: status.conflicted_count,
        }
    }
}

/// Commit metadata.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDto {
    pub id: String,
    pub short_id: String,
    pub subject: String,
    pub message: String,
    pub author_name: String,
    pub author_email: String,
    pub committer_name: String,
    pub committer_email: String,
    pub timestamp: u64,
    pub parents: Vec<String>,
    pub file_count: usize,
}

impl From<&wonder_git::GitCommit> for GitCommitDto {
    fn from(c: &wonder_git::GitCommit) -> Self {
        GitCommitDto {
            id: c.id.clone(),
            short_id: c.short_id.clone(),
            subject: c.subject.clone(),
            message: c.message.clone(),
            author_name: c.author_name.clone(),
            author_email: c.author_email.clone(),
            committer_name: c.committer_name.clone(),
            committer_email: c.committer_email.clone(),
            timestamp: c.timestamp,
            parents: c.parents.clone(),
            file_count: c.file_count,
        }
    }
}

/// History entry: commit plus changed files.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntryDto {
    pub commit: GitCommitDto,
    pub files: Vec<GitChangeDto>,
}

impl From<wonder_git::HistoryEntry> for HistoryEntryDto {
    fn from(e: wonder_git::HistoryEntry) -> Self {
        HistoryEntryDto {
            commit: GitCommitDto::from(&e.commit),
            files: e.files.iter().map(|f| GitChangeDto {
                path: f.path.clone(),
                old_path: f.old_path.clone(),
                change_type: f.change_type.to_string(),
                staged: f.staged,
                unstaged: f.unstaged,
                untracked: f.untracked,
                conflicted: f.conflicted,
                ignored: f.ignored,
            }).collect(),
        }
    }
}

/// Commit comparison result.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCompareDto {
    pub base: String,
    pub target: String,
    pub changes: Vec<GitChangeDto>,
    pub truncated: bool,
}

impl From<&wonder_git::GitCompare> for GitCompareDto {
    fn from(c: &wonder_git::GitCompare) -> Self {
        GitCompareDto {
            base: c.base.clone(),
            target: c.target.clone(),
            changes: c.changes.iter().map(|f| GitChangeDto {
                path: f.path.clone(),
                old_path: f.old_path.clone(),
                change_type: f.change_type.to_string(),
                staged: f.staged,
                unstaged: f.unstaged,
                untracked: f.untracked,
                conflicted: f.conflicted,
                ignored: f.ignored,
            }).collect(),
            truncated: c.truncated,
        }
    }
}

/// A symbol that may have changed in a Git-modified file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedSymbolDto {
    pub file: String,
    pub change_type: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    /// Symbols defined (exported) in this file.
    pub defined: Vec<String>,
    /// Other files that reference symbols from this file.
    pub referenced_by: Vec<GitReferencedSymbolDto>,
    /// Whether exports were changed (file added/modified).
    pub exports_changed: bool,
    /// Whether imports were changed.
    pub imports_changed: bool,
    /// Human-readable note about confidence/limitations.
    pub note: Option<String>,
}

/// A symbol from a changed file that is referenced by other files.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitReferencedSymbolDto {
    pub symbol: String,
    pub referencing_files: Vec<String>,
}

/// Collection of changed symbols.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedSymbolsDto {
    pub repo_root: String,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub changed_symbols: Vec<GitChangedSymbolDto>,
    pub total: usize,
    pub truncated: bool,
}

/// A file affected by Git changes (directly changed or via impact traversal).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAffectedFileDto {
    pub file: String,
    pub depth: u32,
    pub change_type: String,
    pub via: String,
    pub via_spec: String,
    pub via_line: u32,
    pub path: Vec<String>,
    pub estimated: bool,
}

/// A symbol affected by Git changes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAffectedSymbolDto {
    pub file: String,
    pub line: u32,
    pub symbol: String,
    pub change_file: String,
    pub via: String,
    pub estimated: bool,
    pub affected_symbol: String,
}

/// Change-impact result for Git changes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeImpactDto {
    pub repo_root: String,
    pub branch: Option<String>,
    pub head_commit: Option<String>,
    pub direction: String,
    pub affected_files: Vec<GitAffectedFileDto>,
    pub affected_symbols: Vec<GitAffectedSymbolDto>,
    pub total_files: usize,
    pub total_symbols: usize,
    pub truncated_files: bool,
}

use std::collections::BTreeSet;


// ---------------------------------------------------------------------------
// Account DTOs
// ---------------------------------------------------------------------------

/// Summary of an account (token excluded).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummaryDto {
    pub id: String,
    pub name: String,
    pub git_name: String,
    pub git_email: String,
    pub github_username: Option<String>,
    pub is_default: bool,
    pub created_at: u64,
}

impl From<&wonder_accounts::AccountSummary> for AccountSummaryDto {
    fn from(s: &wonder_accounts::AccountSummary) -> Self {
        AccountSummaryDto {
            id: s.id.clone(),
            name: s.name.clone(),
            git_name: s.git_name.clone(),
            git_email: s.git_email.clone(),
            github_username: s.github_username.clone(),
            is_default: s.is_default,
            created_at: s.created_at,
        }
    }
}

/// Result of switching accounts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccountResultDto {
    pub account_id: String,
    pub name: String,
    pub git_written_local: bool,
    pub git_written_global: bool,
    pub repo_credentials_written: bool,
    pub github_login_switched: bool,
    pub github_active_account: Option<String>,
    pub github_needs_signin: Option<String>,
    pub warnings: Vec<String>,
}

impl From<&wonder_accounts::SwitchAccountResult> for SwitchAccountResultDto {
    fn from(r: &wonder_accounts::SwitchAccountResult) -> Self {
        SwitchAccountResultDto {
            account_id: r.account_id.clone(),
            name: r.name.clone(),
            git_written_local: r.git_written_local,
            git_written_global: r.git_written_global,
            repo_credentials_written: r.repo_credentials_written,
            github_login_switched: r.github_login_switched,
            github_active_account: r.github_active_account.clone(),
            github_needs_signin: r.github_needs_signin.clone(),
            warnings: r.warnings.clone(),
        }
    }
}

/// Snapshot of the identity configuration for a workspace.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoAccountStatusDto {
    pub workspace_root: String,
    pub commit_name: Option<String>,
    pub commit_email: Option<String>,
    pub gh_available: bool,
    pub gh_active_account: Option<String>,
    pub gh_signed_in_accounts: Vec<String>,
    pub repo_push_account: Option<String>,
    pub push_account: Option<String>,
    pub expected_account: Option<String>,
    pub mismatch: bool,
    pub warnings: Vec<String>,
}

impl From<&wonder_accounts::RepoAccountStatus> for RepoAccountStatusDto {
    fn from(s: &wonder_accounts::RepoAccountStatus) -> Self {
        RepoAccountStatusDto {
            workspace_root: s.workspace_root.clone(),
            commit_name: s.commit_name.clone(),
            commit_email: s.commit_email.clone(),
            gh_available: s.gh_available,
            gh_active_account: s.gh_active_account.clone(),
            gh_signed_in_accounts: s.gh_signed_in_accounts.clone(),
            repo_push_account: s.repo_push_account.clone(),
            push_account: s.push_account.clone(),
            expected_account: s.expected_account.clone(),
            mismatch: s.mismatch,
            warnings: s.warnings.clone(),
        }
    }
}

// ---------------------------------------------------------------------------
// Software Intelligence Graph (SIG) query surface
// ---------------------------------------------------------------------------

use serde::Deserialize;
use wonder_sig::{self, Confidence, Direction, EdgeKind, RuntimeEvent, SigGraph, TraverseOptions};
use wonder_sig::NodeKind as SigNodeKind;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigOverviewDto {
    pub root_name: String,
    /// SIG mutation revision.
    pub revision: u64,
    /// Filesystem generation the SIG was last synced against.
    pub fs_generation: u64,
    /// Current filesystem-graph generation.
    pub graph_generation: u64,
    pub freshness: Freshness,
    pub stats: wonder_sig::SigStats,
    /// True when the SIG has not caught up with the filesystem graph.
    pub stale: bool,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigChangesDto {
    pub since_generation: u64,
    /// Node ids whose `lastSeenGen` is newer than `since_generation`.
    pub changes: Vec<String>,
    pub truncated: bool,
    pub revision: u64,
    pub git: Option<GitStatusDto>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigVerifyCommand {
    pub name: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default = "default_cmd_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_cmd_timeout_ms() -> u64 {
    120_000
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigCommandResult {
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    /// Last ~4 KiB of combined stdout+stderr for triage.
    pub output_tail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigFileCoverage {
    pub path: String,
    pub change_type: String,
    /// Whether the code index holds parsed facts for this file.
    pub analysed: bool,
    /// Whether the stored (size, mtime) signature still matches the file on disk.
    pub fresh: bool,
    /// Whether the SIG contains a file node for it.
    pub in_sig: bool,
    pub is_test: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigVerifyDto {
    pub report: wonder_sig::VerifyReport,
    /// Per-changed-file analysis coverage (empty when git is unavailable).
    pub change_coverage: Vec<SigFileCoverage>,
    pub commands: Vec<SigCommandResult>,
    pub revision: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SigRuntimeEventDto {
    pub service: String,
    pub operation: String,
    #[serde(default, alias = "target_service")]
    pub target_service: Option<String>,
    #[serde(default, alias = "target_path")]
    pub target_path: Option<String>,
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default, alias = "at_ms")]
    pub at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigRuntimeRecordDto {
    pub accepted: usize,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SigCoverageDto {
    /// Human/agent-readable coverage caveats (extraction scope, gaps).
    pub notes: Vec<String>,
    /// Files seen by the scan but not analysed, with the reason.
    pub skipped_files: Vec<(String, String)>,
    pub stats: wonder_sig::SigStats,
    pub revision: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigDeclareNodeDto {
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub rel_path: Option<String>,
    #[serde(default)]
    pub meta: serde_json::Value,
    #[serde(default)]
    pub confidence: Option<Confidence>,
    #[serde(default)]
    pub provenance: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigDeclareEdgeDto {
    pub from: String,
    pub to: String,
    pub kind: String,
    #[serde(default)]
    pub confidence: Option<Confidence>,
    #[serde(default)]
    pub provenance: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
}

impl WonderService {
    fn sig_seed_one(sig: &SigGraph, reference: &str) -> Result<String, ServiceError> {
        let seeds = sig.resolve_ref(reference);
        seeds.into_iter().next().ok_or_else(|| {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "no SIG node matches the reference");
            e.details = Some(serde_json::json!({ "reference": reference }));
            e
        })
    }

    fn sig_seed_many(sig: &SigGraph, reference: &str, cap: usize) -> Result<Vec<String>, ServiceError> {
        let seeds = sig.resolve_ref(reference);
        if seeds.is_empty() {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "no SIG node matches the reference");
            e.details = Some(serde_json::json!({ "reference": reference }));
            return Err(e);
        }
        Ok(seeds.into_iter().take(cap).collect())
    }

    fn traverse_opts(
        direction: Direction,
        depth: u32,
        limit: usize,
        kinds: Vec<EdgeKind>,
        include_low: bool,
    ) -> TraverseOptions {
        TraverseOptions {
            direction,
            max_depth: depth.clamp(1, wonder_sig::MAX_TRAVERSAL_DEPTH),
            max_items: limit.clamp(1, wonder_sig::MAX_IMPACT_ITEMS),
            edge_kinds: kinds,
            min_score: 0.0,
            include_low_confidence: include_low,
            max_runtime_age_ms: None,
        }
    }

    /// Project overview for agents: revision, freshness, per-kind counts.
    pub fn sig_overview(&self) -> SigOverviewDto {
        let s = self.engine.state();
        let stats = s.sig.stats();
        SigOverviewDto {
            root_name: s.sig.root_name.clone(),
            revision: stats.generation,
            fs_generation: stats.fs_generation,
            graph_generation: s.graph.generation,
            freshness: s.freshness,
            stale: stats.fs_generation != s.graph.generation,
            stats,
            limitations: vec![
                "structural facts come from tree-sitter parsing of supported languages only".into(),
                "semantic feature relations are inferred, not verified".into(),
                "runtime edges exist only for explicitly ingested traces".into(),
            ],
        }
    }

    /// Search SIG nodes by substring over id/name/path, optionally by kind.
    pub fn sig_find(&self, query: &str, kind: Option<String>, limit: usize) -> Vec<wonder_sig::SigNode> {
        let s = self.engine.state();
        let kind = kind.as_deref().and_then(SigNodeKind::parse);
        s.sig
            .find_nodes(query, kind, limit.clamp(1, 500))
            .into_iter()
            .cloned()
            .collect()
    }

    /// Resolve a reference (node id, `path`, `path::symbol`, `feature:x`, ...)
    /// to a single SIG node.
    pub fn sig_node(&self, reference: &str) -> Result<wonder_sig::SigNode, ServiceError> {
        let s = self.engine.state();
        let id = Self::sig_seed_one(&s.sig, reference)?;
        s.sig.node(&id).cloned().ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::NodeNotFound, "SIG node vanished during lookup")
        })
    }

    /// Neighbourhood around a node up to `hops` (clamped 1..=6).
    pub fn sig_context(&self, reference: &str, hops: u32) -> Result<wonder_sig::ContextResult, ServiceError> {
        let s = self.engine.state();
        let id = Self::sig_seed_one(&s.sig, reference)?;
        s.sig.context(&id, hops.clamp(1, 6)).ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::NodeNotFound, "no SIG node matches the reference")
        })
    }

    /// What the referenced node depends on (downstream of its imports/calls).
    pub fn sig_dependencies(
        &self,
        reference: &str,
        depth: u32,
        limit: usize,
        include_low_confidence: bool,
    ) -> Result<wonder_sig::TraversalResult, ServiceError> {
        let s = self.engine.state();
        let seeds = Self::sig_seed_many(&s.sig, reference, 8)?;
        Ok(s.sig.traverse(
            &seeds,
            &Self::traverse_opts(Direction::Dependencies, depth, limit, vec![], include_low_confidence),
        ))
    }

    /// What depends on the referenced node (reverse impact surface).
    pub fn sig_references(
        &self,
        reference: &str,
        depth: u32,
        limit: usize,
        include_low_confidence: bool,
    ) -> Result<wonder_sig::TraversalResult, ServiceError> {
        let s = self.engine.state();
        let seeds = Self::sig_seed_many(&s.sig, reference, 8)?;
        Ok(s.sig.traverse(
            &seeds,
            &Self::traverse_opts(Direction::Dependents, depth, limit, vec![], include_low_confidence),
        ))
    }

    /// Full change-impact analysis with risk scoring, related tests and
    /// honest limitations.
    pub fn sig_impact(
        &self,
        reference: &str,
        direction: &str,
        depth: u32,
        limit: usize,
    ) -> Result<wonder_sig::ImpactReport, ServiceError> {
        let s = self.engine.state();
        let seeds = Self::sig_seed_many(&s.sig, reference, 8)?;
        let dir = match direction {
            "dependencies" | "dependency" | "down" => Direction::Dependencies,
            "both" => Direction::Both,
            _ => Direction::Dependents,
        };
        Ok(s.sig.impact(&seeds, &Self::traverse_opts(dir, depth, limit, vec![], true)))
    }

    /// Shortest evidence path between two references.
    pub fn sig_trace(&self, from: &str, to: &str, depth: u32) -> Result<wonder_sig::PathResult, ServiceError> {
        let s = self.engine.state();
        let f = Self::sig_seed_one(&s.sig, from)?;
        let t = Self::sig_seed_one(&s.sig, to)?;
        Ok(s.sig.trace_path(&f, &t, depth.clamp(1, wonder_sig::MAX_TRAVERSAL_DEPTH)))
    }

    /// Feature-level context: resolves the reference to its owning feature
    /// node (or uses the node itself when it already is a feature).
    pub fn sig_feature(&self, reference: &str, hops: u32) -> Result<wonder_sig::ContextResult, ServiceError> {
        let s = self.engine.state();
        let seeds = Self::sig_seed_many(&s.sig, reference, 8)?;
        let feature_id = seeds
            .iter()
            .find_map(|id| {
                let n = s.sig.node(id)?;
                if n.kind == SigNodeKind::Feature {
                    return Some(id.clone());
                }
                n.rel_path
                    .as_deref()
                    .map(|rel| wonder_sig::feature_node_id(&SigGraph::feature_for_path(rel)))
            })
            .or_else(|| seeds.first().cloned());
        let Some(fid) = feature_id else {
            return Err(ServiceError::new(ServiceErrorKind::NodeNotFound, "no SIG node matches the reference"));
        };
        if s.sig.node(&fid).is_none() {
            let mut e = ServiceError::new(ServiceErrorKind::NodeNotFound, "no feature node for this reference");
            e.details = Some(serde_json::json!({ "reference": reference, "resolved": fid }));
            return Err(e);
        }
        Ok(s.sig.context(&fid, hops.clamp(1, 6)).unwrap())
    }

    /// Tests that (transitively, via `Tests` edges) cover the reference.
    pub fn sig_tests(
        &self,
        reference: &str,
        depth: u32,
        limit: usize,
    ) -> Result<wonder_sig::TraversalResult, ServiceError> {
        let s = self.engine.state();
        let mut seeds = Self::sig_seed_many(&s.sig, reference, 8)?;
        // Tests edges are file-level; map symbol seeds to their file node.
        seeds = seeds
            .iter()
            .map(|id| {
                s.sig
                    .node(id)
                    .and_then(|n| n.rel_path.as_deref())
                    .map(|rel| wonder_sig::file_node_id(rel))
                    .filter(|fid| s.sig.node(fid).is_some())
                    .unwrap_or_else(|| id.clone())
            })
            .collect();
        seeds.sort();
        seeds.dedup();
        let mut res = s.sig.traverse(
            &seeds,
            &Self::traverse_opts(
                Direction::Dependents,
                depth,
                limit,
                vec![EdgeKind::Tests],
                true,
            ),
        );
        res.items.retain(|i| {
            s.sig
                .node(&i.node_id)
                .map(|n| n.is_test || n.kind == SigNodeKind::File)
                .unwrap_or(false)
        });
        // In-file tests (`#[cfg(test)]` modules, `#[test]` fns, `test_*`)
        // live inside the seed file itself — no Tests edge is needed to find
        // them. Surface test-scoped symbol members of seed files directly.
        let mut seen: std::collections::HashSet<String> = res.items.iter().map(|i| i.node_id.clone()).collect();
        for seed in &seeds {
            let Some(n) = s.sig.node(seed) else { continue };
            let Some(rel) = n.rel_path.clone() else { continue };
            for member in s.sig.file_members(&rel) {
                let Some(mn) = s.sig.node(member) else { continue };
                if mn.kind == SigNodeKind::Symbol && mn.is_test && seen.insert(member.clone()) {
                    res.items.push(wonder_sig::TraversalItem {
                        node_id: member.clone(),
                        kind: mn.kind,
                        name: mn.name.clone(),
                        rel_path: mn.rel_path.clone(),
                        depth: 0,
                        score: 1.0,
                        min_confidence: mn.confidence,
                        path: vec![seed.clone(), member.clone()],
                        edge_kinds: vec![EdgeKind::Tests],
                    });
                }
            }
        }
        res.items.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then(a.node_id.cmp(&b.node_id)));
        res.total = res.items.len();
        res.limitations.push(
            "In-file test symbols are reported at depth 0; coverage via Tests edges is file-level and may over-approximate.".into(),
        );
        Ok(res)
    }

    /// Graph nodes changed since a SIG generation, plus git working-tree
    /// status when a repository is present.
    pub fn sig_changes(&mut self, since_generation: u64, limit: usize) -> SigChangesDto {
        let cap = limit.clamp(1, 10_000);
        let (changes, revision) = {
            let s = self.engine.state();
            let stats = s.sig.stats();
            (s.sig.changes_since(since_generation, cap + 1), stats.generation)
        };
        let truncated = changes.len() > cap;
        let mut changes = changes;
        changes.truncate(cap);
        let git = self
            .git_repo()
            .and_then(|repo| {
                repo.status(&wonder_git::StatusOptions {
                    include_untracked: true,
                    include_ignored: false,
                    limit: 500,
                })
                .ok()
            })
            .map(|st| GitStatusDto::from(&st, self.engine.root()));
        SigChangesDto { since_generation, changes, truncated, revision, git }
    }

    /// Graph consistency + staleness report, plus per-changed-file analysis
    /// coverage and optional verification commands (typecheck/lint/test).
    pub fn sig_verify(&mut self, commands: Vec<SigVerifyCommand>) -> SigVerifyDto {
        let (report, revision) = {
            let s = self.engine.state();
            let report = s.sig.verify(s.graph.generation);
            let revision = report.generation;
            (report, revision)
        };

        // Change coverage: which git-changed files are analysed and fresh.
        let mut change_coverage = Vec::new();
        if let Some(repo) = self.git_repo() {
            if let Ok(status) = repo.status(&wonder_git::StatusOptions {
                include_untracked: true,
                include_ignored: false,
                limit: 500,
            }) {
                let workspace_rel = status.workspace_rel.trim_end_matches('/').to_string();
                let prefix = if workspace_rel.is_empty() {
                    String::new()
                } else {
                    format!("{workspace_rel}/")
                };
                let s = self.engine.state();
                for ch in status.changes.iter().take(500) {
                    let mut rel = ch.path.clone();
                    if let Some(stripped) = rel.strip_prefix(&prefix) {
                        rel = stripped.to_string();
                    }
                    let abs = self.engine.root().join(&rel);
                    let (size, mtime) = std::fs::metadata(&abs)
                        .ok()
                        .map(|md| {
                            (
                                md.len(),
                                md.modified()
                                    .ok()
                                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                    .map(|d| d.as_secs())
                                    .unwrap_or(0),
                            )
                        })
                        .unwrap_or((0, 0));
                    let analysed = s.code.signature(&rel);
                    change_coverage.push(SigFileCoverage {
                        path: rel.clone(),
                        change_type: ch.change_type.to_string(),
                        analysed: analysed.is_some(),
                        fresh: analysed == Some((size, mtime)),
                        in_sig: s.sig.node(&wonder_sig::file_node_id(&rel)).is_some(),
                        is_test: wonder_sig::looks_like_test(&rel, &rel),
                    });
                }
            }
        }

        // Verification commands: bounded, captured, never interactive.
        let mut results = Vec::new();
        for cmd in commands.into_iter().take(16) {
            results.push(run_verify_command(&self.engine.root(), cmd));
        }

        SigVerifyDto { report, change_coverage, commands: results, revision }
    }

    /// Trigger a full re-index (delegates to the engine rescan path).
    pub fn sig_update(&self) -> Result<RescanDto, ServiceError> {
        self.rescan()
    }

    /// Evidence report for a node: the node itself plus every edge that
    /// references it, with provenance and confidence.
    pub fn sig_evidence(&self, reference: &str) -> Result<wonder_sig::EvidenceReport, ServiceError> {
        let s = self.engine.state();
        let id = Self::sig_seed_one(&s.sig, reference)?;
        Ok(wonder_sig::EvidenceReport {
            subject: id.clone(),
            node: s.sig.node(&id).cloned(),
            edges: s.sig.evidence_for(&id).into_iter().cloned().collect(),
            revision: s.sig.generation,
        })
    }

    /// Ingest runtime observations (execution traces). Each event creates or
    /// reinforces service/event/endpoint/datastore nodes and runtime edges.
    pub fn sig_runtime_record(&self, events: Vec<SigRuntimeEventDto>) -> SigRuntimeRecordDto {
        let events: Vec<RuntimeEvent> = events
            .into_iter()
            .take(10_000)
            .map(|e| RuntimeEvent {
                service: e.service,
                operation: e.operation,
                target_service: e.target_service,
                target_path: e.target_path,
                event: e.event,
                kind: e.kind,
                at_ms: e.at_ms,
            })
            .collect();
        let mut s = self.engine.state_write();
        let accepted = s.sig.ingest_runtime(&events);
        SigRuntimeRecordDto { accepted, revision: s.sig.generation }
    }

    /// Declare a semantic/agent-proposed node. Confidence is capped at
    /// `Inferred` unless a verifying provenance is supplied.
    pub fn sig_declare_node(&self, dto: SigDeclareNodeDto) -> Result<String, ServiceError> {
        let kind = SigNodeKind::parse(&dto.kind).ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::PathInvalid, format!("unknown node kind: {}", dto.kind))
        })?;
        let name = dto.name.trim();
        if name.is_empty() || name.len() > 256 {
            return Err(ServiceError::new(ServiceErrorKind::PathInvalid, "invalid node name"));
        }
        let mut s = self.engine.state_write();
        Ok(s.sig.declare_node(
            kind,
            name,
            dto.id,
            dto.rel_path,
            dto.meta,
            dto.confidence.unwrap_or(Confidence::Inferred),
            dto.provenance.as_deref().unwrap_or("agent"),
        ))
    }

    /// Propose an edge between two SIG nodes (by id or reference).
    pub fn sig_declare_edge(&self, dto: SigDeclareEdgeDto) -> Result<bool, ServiceError> {
        let kind = EdgeKind::parse(&dto.kind).ok_or_else(|| {
            ServiceError::new(ServiceErrorKind::PathInvalid, format!("unknown edge kind: {}", dto.kind))
        })?;
        let s_ro = self.engine.state();
        let from = Self::sig_seed_one(&s_ro.sig, &dto.from)?;
        let to = Self::sig_seed_one(&s_ro.sig, &dto.to)?;
        drop(s_ro);
        let mut s = self.engine.state_write();
        Ok(s.sig.propose_edge(
            &from,
            &to,
            kind,
            dto.confidence.unwrap_or(Confidence::Inferred),
            dto.provenance.as_deref().unwrap_or("agent"),
            dto.detail,
        ))
    }

    /// Coverage disclosure: what the graph can and cannot see — extraction
    /// scope, skipped/truncated files, unresolved imports, runtime presence.
    /// Agents should read this before interpreting empty results.
    pub fn sig_coverage(&self) -> SigCoverageDto {
        let s = self.engine.state();
        let stats = s.sig.stats();
        SigCoverageDto {
            notes: s.sig.coverage_notes(),
            skipped_files: s.sig.skipped_files().iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            stats,
            revision: s.sig.generation,
        }
    }

    /// Edges retired by relationship changes (deletes, resyncs, renames) —
    /// historical evidence, never part of live traversal.
    pub fn sig_history(&self, limit: usize) -> Vec<wonder_sig::SigEdge> {
        self.engine
            .state()
            .sig
            .historical_edges()
            .into_iter()
            .take(limit.clamp(1, 5_000))
            .cloned()
            .collect()
    }

    /// Runtime-observed edges with no static counterpart — candidate
    /// relationships static analysis cannot see. Observed ≠ verified.
    pub fn sig_runtime_divergence(&self) -> Vec<wonder_sig::SigEdge> {
        self.engine.state().sig.runtime_divergence()
    }

    /// Full SIG export as JSON (nodes + edges + stats).
    pub fn sig_export(&self) -> serde_json::Value {
        self.engine.state().sig.export_json()
    }
}

/// Run one verification command with a hard timeout. Output is captured and
/// only a tail is retained — commands must not be interactive.
fn run_verify_command(root: &Path, cmd: SigVerifyCommand) -> SigCommandResult {
    let started = std::time::Instant::now();
    let timeout = std::time::Duration::from_millis(cmd.timeout_ms.clamp(1, 600_000));
    let mut child = match std::process::Command::new(&cmd.program)
        .args(&cmd.args)
        .current_dir(root)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .stdin(std::process::Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return SigCommandResult {
                name: cmd.name,
                program: cmd.program,
                args: cmd.args,
                exit_code: None,
                timed_out: false,
                duration_ms: started.elapsed().as_millis() as u64,
                output_tail: format!("spawn failed: {e}"),
            }
        }
    };
    let deadline = started + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Err(_) => break None,
        }
    };
    // Drain output after exit (bounded by OS pipe buffers; commands in tests
    // are expected to be quiet — tail kept small regardless).
    let mut out = String::new();
    if let Some(mut so) = child.stdout.take() {
        let mut buf = [0u8; 8192];
        loop {
            match so.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if out.len() > 65_536 {
                        out.drain(..32_768);
                    }
                }
            }
        }
    }
    if let Some(mut se) = child.stderr.take() {
        let mut buf = [0u8; 8192];
        loop {
            match se.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if out.len() > 65_536 {
                        out.drain(..32_768);
                    }
                }
            }
        }
    }
    let tail: String = out.chars().rev().take(4096).collect::<String>().chars().rev().collect();
    SigCommandResult {
        name: cmd.name,
        program: cmd.program,
        args: cmd.args,
        exit_code: status.as_ref().and_then(|s| s.code()),
        timed_out: status.is_none(),
        duration_ms: started.elapsed().as_millis() as u64,
        output_tail: tail,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;
    use wonder_ignore::IgnoreConfig;

    fn service(files: &[(&str, &[u8])]) -> (tempfile::TempDir, WonderService) {
        let d = tempfile::tempdir().unwrap();
        for (rel, content) in files {
            let p = d.path().join(rel);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(p, content).unwrap();
        }
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        (d, WonderService::new(e))
    }

    #[test]
    fn clean_rel_rules() {
        assert!(clean_rel("../etc/passwd").is_none());
        assert!(clean_rel("/etc/passwd").is_none());
        assert!(clean_rel("a/../../b").is_none());
        assert!(clean_rel("a\0b").is_none());
        assert_eq!(clean_rel("./a//b").as_deref(), Some("a/b"));
        assert_eq!(clean_rel("").as_deref(), Some(""));
    }

    #[test]
    fn graph_view_uses_string_ids_and_reports_counts() {
        let (_d, s) = service(&[("src/a.ts", b"x"), ("README.md", b"# hi")]);
        let v = s.graph_view("", 2, true).unwrap();
        assert!(v.nodes.iter().all(|n| n.id.parse::<u64>().is_ok()));
        assert!(v.edges.iter().all(|e| e.from.parse::<u64>().is_ok() && e.to.parse::<u64>().is_ok()));
        assert!(v.nodes.iter().any(|n| n.rel_path == "src/a.ts" && n.kind == NodeKind::File));
        assert!(v.child_counts.values().any(|c| *c > 0));
        assert!(!v.truncated);
    }

    #[test]
    fn graph_view_depth_zero_shows_trees_deeper_than_64() {
        let deep: String = (0..80).map(|i| format!("d{i}/")).collect();
        let file = format!("{deep}leaf.ts");
        let (_d, s) = service(&[(file.as_str(), b"x")]);
        let limited = s.graph_view("", 64, true).unwrap();
        assert!(!limited.nodes.iter().any(|n| n.rel_path == file));
        let all = s.graph_view("", 0, true).unwrap();
        assert!(all.nodes.iter().any(|n| n.rel_path == file));
        assert!(!all.truncated);
    }

    #[test]
    fn view_node_requires_valid_path_and_known_node() {
        let (_d, s) = service(&[("a.txt", b"x")]);
        assert_eq!(s.node_get("../x").unwrap_err().kind, ServiceErrorKind::PathInvalid);
        assert_eq!(s.node_get("missing.txt").unwrap_err().kind, ServiceErrorKind::NodeNotFound);
        assert_eq!(s.graph_view("missing", 2, true).unwrap_err().kind, ServiceErrorKind::NodeNotFound);
    }

    #[test]
    fn semantic_query_validates_and_reports_honestly() {
        let (_d, s) = service(&[("src/a.ts", b"export function f() {}\n"), ("src/b.py", b"x = 1\n")]);
        // Unsupported language -> honest "none"/unavailable, never fabricated.
        let ans = s.semantic_query("hover", "src/b.py", 1, Some("x")).unwrap();
        assert_eq!(ans.status, wonder_code::semantic::ResolutionStatus::Unavailable);
        assert_eq!(ans.backend, "none");
        // Bad kind / bad path / bad line rejected.
        assert_eq!(s.semantic_query("bogus", "src/a.ts", 1, None).unwrap_err().kind, ServiceErrorKind::PathInvalid);
        assert_eq!(s.semantic_query("hover", "../x.ts", 1, None).unwrap_err().kind, ServiceErrorKind::PathInvalid);
        assert_eq!(s.semantic_query("hover", "src/a.ts", 0, None).unwrap_err().kind, ServiceErrorKind::PathInvalid);
        // Status lists both language buckets without spawning anything.
        let st = s.semantic_status();
        assert_eq!(st.backends.len(), 2);
        assert!(st.backends.iter().any(|b| b.language == "typescript"));
        assert!(st.backends.iter().any(|b| b.language == "rust"));
    }

    #[test]
    fn resolution_diagnostics_count_tsconfig_path_resolutions() {
        let (_d, s) = service(&[
            (
                "tsconfig.json",
                br#"{"compilerOptions":{"baseUrl":".","paths":{"~/*":["src/*"]}}}"#,
            ),
            ("src/util.ts", b"export const v = 1;\n"),
            ("src/app.ts", b"import { v } from '~/util';\nconsole.log(v);\n"),
        ]);
        let d = s.resolution_diagnostics();
        assert!(
            d.features.iter().any(|f| f == "tsconfig-paths"),
            "expected tsconfig-paths feature, got {d:?}"
        );
        assert!(
            d.tsconfig_paths >= 1,
            "expected at least one tsconfig path resolution, got {d:?}"
        );
    }

    #[test]
    fn preview_reads_text_and_refuses_excluded_binary_dirs_and_escapes() {
        let (_d, s) = service(&[
            ("src/a.txt", b"hello"),
            (".gitignore", b"secret.txt\n"),
            ("secret.txt", b"top secret"),
            ("blob.bin", &[0xff, 0xfe, 0x00, 0x01]),
        ]);
        let p = s.file_preview("src/a.txt").unwrap();
        assert_eq!(p.text.as_deref(), Some("hello"));
        assert!(!p.truncated);
        assert_eq!(s.file_preview("secret.txt").unwrap_err().kind, ServiceErrorKind::ExcludedFromMap);
        let bin = s.file_preview("blob.bin").unwrap();
        assert_eq!(bin.binary, Some(true));
        assert_eq!(s.file_preview("src").unwrap_err().kind, ServiceErrorKind::NotRegularFile);
        assert_eq!(s.file_preview("missing.txt").unwrap_err().kind, ServiceErrorKind::FileNotFound);
        assert_eq!(s.file_preview("../outside").unwrap_err().kind, ServiceErrorKind::PathInvalid);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        fs::write(out.path().join("secret"), "s").unwrap();
        std::os::unix::fs::symlink(out.path().join("secret"), d.path().join("link")).unwrap();
        let root = d.path().canonicalize().unwrap();
        assert!(safe_abs(&root, "link").is_none());
    }

    #[test]
    fn export_contains_every_node_and_writes_nothing() {
        let (d, s) = service(&[("a.txt", b"1"), ("src/b.rs", b"2")]);
        let before: Vec<_> = fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        let snap = s.export_snapshot();
        assert_eq!(snap.nodes.len(), s.engine().state().graph.node_count());
        assert!(snap.nodes.iter().any(|n| n.path == "src/b.rs"));
        let preview = s.export_preview();
        assert_eq!(preview.files[0].nodes, snap.nodes.len());
        assert!(!preview.writes_into_project);
        let after: Vec<_> = fs::read_dir(d.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        let (mut before, mut after) = (before, after);
        before.sort();
        after.sort();
        assert_eq!(before, after);
    }

    #[test]
    fn exclusions_and_explain_are_available() {
        let (_d, s) = service(&[(".mapignore", b"docs/\n"), ("docs/a.md", b"x"), ("a.txt", b"x")]);
        let ex = s.exclusions();
        assert!(ex.mapignore);
        assert!(ex.respect_gitignore);
        assert!(ex.hard.contains(&".git"));
        let why = s.explain("docs/a.md").unwrap();
        assert!(!why.decision.included);
        assert_eq!(why.decision.layer, ".mapignore");
        assert!(s.explain("a.txt").unwrap().decision.included);
    }

    #[test]
    fn code_info_resolves_ts_imports_and_dependents() {
        let (_d, s) = service(&[
            ("src/util.ts", b"export function helper() {}\nexport const V = 1;\n"),
            ("src/app.ts", b"import { helper } from './util';\nimport React from 'react';\nexport function main() { helper(); }\n"),
            ("src/notes.md", b"# not code\n"),
        ]);
        let info = s.code_info("src/app.ts").unwrap();
        let util_import = info.imports.iter().find(|i| i.spec == "./util").unwrap();
        assert_eq!(util_import.resolved.as_deref(), Some("src/util.ts"));
        assert!(info.imports.iter().any(|i| i.spec == "react" && i.resolved.is_none()));
        assert!(info.symbols.iter().any(|s| s.name == "main" && s.exported));

        let util = s.code_info("src/util.ts").unwrap();
        assert_eq!(util.dependents, vec!["src/app.ts".to_string()]);

        let edges = s.code_edges();
        assert!(edges.edges.iter().any(|e| e.from == "src/app.ts" && e.to == "src/util.ts"));
        let stats = s.code_stats();
        assert!(stats.analysed_files >= 2);
        assert!(stats.total_edges >= 1);
    }

    #[test]
    fn code_info_handles_rust_modules_and_cycles() {
        let (_d, s) = service(&[
            ("src/lib.rs", b"mod a;\nmod b;\n"),
            ("src/a.rs", b"use crate::b::B;\npub struct A;\n"),
            ("src/b.rs", b"use crate::a::A;\npub struct B;\n"),
        ]);
        let edges = s.code_edges();
        // lib.rs -> a.rs and lib.rs -> b.rs via `mod` declarations
        assert!(edges.edges.iter().any(|e| e.from == "src/lib.rs" && e.to == "src/a.rs"));
        assert!(edges.edges.iter().any(|e| e.from == "src/lib.rs" && e.to == "src/b.rs"));
        // circular use-declarations both resolve
        assert!(edges.edges.iter().any(|e| e.from == "src/a.rs" && e.to == "src/b.rs"));
        assert!(edges.edges.iter().any(|e| e.from == "src/b.rs" && e.to == "src/a.rs"));
        let a = s.code_info("src/a.rs").unwrap();
        assert!(a.imports.iter().any(|i| i.kind == "use" && i.resolved.as_deref() == Some("src/b.rs")));
    }

    #[test]
    fn code_usages_finds_cross_file_and_same_file_refs() {
        let (_d, s) = service(&[
            ("src/util.ts", b"export function helper() { return inner(); }\nfunction inner() { return 1; }\n"),
            ("src/app.ts", b"import { helper as h } from './util';\nexport function main() { h(); }\n"),
        ]);
        let u = s.code_usages("src/util.ts", "helper").unwrap();
        assert_eq!(u.total, 1);
        assert_eq!(u.usages[0].file, "src/app.ts");
        assert!(!u.usages[0].estimated);
        // same-file: inner() called inside helper's body
        let inner = s.code_usages("src/util.ts", "inner").unwrap();
        assert!(inner.usages.iter().any(|x| x.file == "src/util.ts"));
        // unknown symbol → empty, not an error
        let none = s.code_usages("src/util.ts", "nope").unwrap();
        assert_eq!(none.total, 0);
        assert_eq!(s.code_usages("src/util.ts", "  ").unwrap_err().kind, ServiceErrorKind::PathInvalid);
        assert_eq!(s.code_usages("missing.ts", "x").unwrap_err().kind, ServiceErrorKind::NodeNotFound);
    }

    #[test]
    fn code_info_rejects_bad_paths_and_nonfiles() {
        let (_d, s) = service(&[("src/a.ts", b"export const x = 1;\n")]);
        assert_eq!(s.code_info("../x.ts").unwrap_err().kind, ServiceErrorKind::PathInvalid);
        assert_eq!(s.code_info("missing.ts").unwrap_err().kind, ServiceErrorKind::NodeNotFound);
        assert_eq!(s.code_info("src").unwrap_err().kind, ServiceErrorKind::NotRegularFile);
    }

    #[test]
    fn exclusions_report_whether_gitignore_is_applied() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(".gitignore"), b"secret.txt\n").unwrap();
        fs::write(d.path().join("secret.txt"), b"x").unwrap();
        fs::write(d.path().join("kept.txt"), b"x").unwrap();
        let engine = Engine::open(d.path(), IgnoreConfig { respect_gitignore: false, ..Default::default() }).unwrap();
        assert!(engine.wait_idle(Duration::from_secs(10)));
        let s = WonderService::new(engine);
        let ex = s.exclusions();
        assert!(ex.gitignore);
        assert!(!ex.respect_gitignore);
        assert!(s.graph_view("", 2, false).unwrap().nodes.iter().any(|n| n.rel_path == "secret.txt"));
    }

    // ------------------------------------------------------------------
    // Software Intelligence Graph (SIG) integration tests
    // ------------------------------------------------------------------

    #[test]
    fn sig_indexes_structure_and_reports_overview() {
        let (_d, s) = service(&[
            ("src/util.ts", b"export function helper(x: number): number { return x + 1; }\n"),
            ("src/app.ts", b"import { helper } from './util';\nexport function run() { return helper(1); }\n"),
        ]);
        let ov = s.sig_overview();
        assert!(ov.stats.files >= 2, "stats: {:?}", ov.stats);
        assert!(ov.stats.symbols >= 2);
        assert_eq!(ov.revision, ov.stats.generation);
        assert!(!ov.stale, "SIG should be synced to the current fs generation");
        assert!(!ov.limitations.is_empty());
        let node = s.sig_node("src/util.ts").unwrap();
        assert_eq!(node.kind, wonder_sig::NodeKind::File);
        assert_eq!(node.id, "file:src/util.ts");
        let sym = s.sig_node("src/util.ts::helper").unwrap();
        assert_eq!(sym.kind, wonder_sig::NodeKind::Symbol);
        assert!(sym.line.is_some());
        // Unknown references fail honestly.
        assert_eq!(s.sig_node("no/such/file.ts").unwrap_err().kind, ServiceErrorKind::NodeNotFound);
    }

    #[test]
    fn sig_dependencies_and_references_across_modules() {
        let (_d, s) = service(&[
            ("src/util.ts", b"export function helper(x: number): number { return x + 1; }\nexport const VERSION = 1;\n"),
            ("src/app.ts", b"import { helper } from './util';\nexport function run() { return helper(1); }\n"),
            ("src/other.ts", b"import { VERSION } from './util';\nexport const v = VERSION;\n"),
        ]);
        // app.ts depends on util.ts.
        let deps = s.sig_dependencies("src/app.ts", 2, 200, true).unwrap();
        assert!(
            deps.items.iter().any(|i| i.rel_path.as_deref() == Some("src/util.ts")),
            "dependencies of app.ts: {:?}",
            deps.items.iter().map(|i| i.node_id.clone()).collect::<Vec<_>>()
        );
        // util.ts is referenced by both consumers (shared module, multiple callers).
        let refs = s.sig_references("src/util.ts", 2, 200, true).unwrap();
        let paths: Vec<&str> = refs.items.iter().filter_map(|i| i.rel_path.as_deref()).collect();
        assert!(paths.contains(&"src/app.ts"), "refs: {paths:?}");
        assert!(paths.contains(&"src/other.ts"), "refs: {paths:?}");
        // Symbol-level: references to `helper` reach the calling file.
        let srefs = s.sig_references("src/util.ts::helper", 3, 200, true).unwrap();
        assert!(
            srefs.items.iter().any(|i| i.rel_path.as_deref() == Some("src/app.ts")),
            "symbol refs: {:?}",
            srefs.items.iter().map(|i| i.node_id.clone()).collect::<Vec<_>>()
        );
        // Impact analysis: affected files + honest limitations.
        let imp = s.sig_impact("src/util.ts", "dependents", 3, 200).unwrap();
        assert!(imp.affected_files.contains(&"src/app.ts".to_string()));
        assert!(imp.affected_files.contains(&"src/other.ts".to_string()));
        assert!(!imp.limitations.is_empty());
        assert!(imp.risk.score >= 0.0 && imp.risk.score <= 1.0);
    }

    #[test]
    fn sig_features_and_test_edges() {
        let (_d, s) = service(&[
            ("src/billing/invoice.ts", b"export function total() { return 42; }\n"),
            ("src/billing/receipt.ts", b"import { total } from './invoice';\nexport const r = total();\n"),
            ("src/billing/invoice.test.ts", b"import { total } from './invoice';\nexport const t = total();\n"),
            ("src/auth/login.ts", b"export function login() {}\n"),
        ]);
        // Feature context groups the billing files under feature:billing.
        let f = s.sig_feature("src/billing/invoice.ts", 2).unwrap();
        assert!(
            f.nodes.iter().any(|n| n.id == "feature:billing"),
            "feature nodes: {:?}",
            f.nodes.iter().map(|n| n.id.clone()).collect::<Vec<_>>()
        );
        // Tests edge: the test file is discovered as covering invoice.ts.
        let t = s.sig_tests("src/billing/invoice.ts", 3, 50).unwrap();
        assert!(
            t.items.iter().any(|i| i.rel_path.as_deref() == Some("src/billing/invoice.test.ts")),
            "tests: {:?}",
            t.items.iter().map(|i| i.node_id.clone()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn sig_runtime_record_creates_observed_edges() {
        let (_d, s) = service(&[("src/app.ts", b"export function run() {}\n")]);
        let before = s.sig_overview().stats.runtime_edges;
        let rec = s.sig_runtime_record(vec![SigRuntimeEventDto {
            service: "api".into(),
            operation: "GET /run".into(),
            target_service: Some("worker".into()),
            target_path: Some("src/app.ts".into()),
            event: None,
            kind: Some("http".into()),
            at_ms: None,
        }]);
        assert_eq!(rec.accepted, 1);
        let after = s.sig_overview().stats;
        assert!(after.runtime_edges > before, "runtime edges: {before} -> {}", after.runtime_edges);
        // The service node is now searchable.
        let hits = s.sig_find("api", Some("service".into()), 10);
        assert!(hits.iter().any(|n| n.id == "service:api" && n.confidence == wonder_sig::Confidence::Observed));
        // Context around the file shows the runtime edge.
        let ctx = s.sig_context("src/app.ts", 2).unwrap();
        assert!(ctx.edges.iter().any(|e| e.layer == wonder_sig::EdgeLayer::Runtime));
    }

    #[test]
    fn sig_verify_reports_and_runs_commands() {
        let (_d, mut s) = service(&[("src/a.ts", b"export const x = 1;\n")]);
        let v = s.sig_verify(vec![SigVerifyCommand {
            name: "noop".into(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "exit 0".into()],
            timeout_ms: 10_000,
        }]);
        assert!(v.report.nodes > 0);
        assert!(!v.report.stale);
        assert_eq!(v.commands.len(), 1);
        assert_eq!(v.commands[0].exit_code, Some(0));
        assert!(!v.commands[0].timed_out);
        // A failing command reports its exit code honestly.
        let v2 = s.sig_verify(vec![SigVerifyCommand {
            name: "fail".into(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "exit 3".into()],
            timeout_ms: 10_000,
        }]);
        assert_eq!(v2.commands[0].exit_code, Some(3));
    }

    #[test]
    fn sig_survives_rename_and_delete() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(d.path().join("src")).unwrap();
        fs::write(d.path().join("src/a.ts"), b"export function fa() {}\n").unwrap();
        fs::write(d.path().join("src/b.ts"), b"import { fa } from './a';\nexport const x = fa;\n").unwrap();
        let e = Engine::open(d.path(), IgnoreConfig::default()).unwrap();
        assert!(e.wait_idle(Duration::from_secs(10)));
        let mut s = WonderService::new(e);
        assert!(s.sig_node("src/a.ts").is_ok());

        // Rename a.ts -> c.ts, then force a reconcile. Poll the SIG rather than
        // wait_idle: the rescan command is queued asynchronously and wait_idle
        // can observe the pre-rescan idle state.
        fs::rename(d.path().join("src/a.ts"), d.path().join("src/c.ts")).unwrap();
        fs::write(d.path().join("src/b.ts"), b"import { fa } from './c';\nexport const x = fa;\n").unwrap();
        assert!(s.rescan().unwrap().accepted);
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while std::time::Instant::now() < deadline && s.sig_node("src/c.ts").is_err() {
            std::thread::sleep(Duration::from_millis(50));
        }

        // The SIG tracks the new path; dependents follow the rename.
        assert!(s.sig_node("src/c.ts").is_ok(), "renamed file missing from SIG");
        let refs = s.sig_references("src/c.ts", 2, 200, true).unwrap();
        assert!(refs.items.iter().any(|i| i.rel_path.as_deref() == Some("src/b.ts")));

        // Delete c.ts entirely.
        fs::remove_file(d.path().join("src/c.ts")).unwrap();
        assert!(s.rescan().unwrap().accepted);
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while std::time::Instant::now() < deadline && s.sig_node("src/c.ts").is_ok() {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(s.sig_node("src/c.ts").is_err(), "deleted file still in SIG");
        // Verify stays consistent (no dangling edges reported as stale).
        let v = s.sig_verify(vec![]);
        assert!(!v.report.stale);
    }

    #[test]
    fn sig_context_and_evidence_are_evidence_backed() {
        let (_d, s) = service(&[
            ("src/util.ts", b"export function helper() {}\n"),
            ("src/app.ts", b"import { helper } from './util';\nexport function run() { helper(); }\n"),
        ]);
        let ctx = s.sig_context("src/util.ts", 2).unwrap();
        assert!(!ctx.nodes.is_empty());
        assert!(ctx.edges.iter().any(|e| e.evidence.len() > 0 || e.provenance.len() > 0));
        let ev = s.sig_evidence("src/util.ts").unwrap();
        assert_eq!(ev.subject, "file:src/util.ts");
        assert!(ev.edges.iter().any(|e| e.to == "file:src/util.ts" || e.from == "file:src/util.ts"));
        // Trace path between the two files exists.
        let path = s.sig_trace("src/app.ts", "src/util.ts", 4).unwrap();
        assert!(path.found, "steps: {:?}", path.steps);
    }
}
