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
}
