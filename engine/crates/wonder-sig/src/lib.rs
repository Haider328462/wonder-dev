//! Software Intelligence Graph (SIG).
//!
//! A unified, typed, evidence-backed graph that sits above the filesystem
//! graph (`wonder-graph`) and the code index (`wonder-code`). Where the file
//! graph knows *paths* and the code index knows *symbols*, the SIG knows
//! *meaning*: which files, symbols, features, endpoints, data stores,
//! services and events relate to each other, and *why* we believe it.
//!
//! Design rules (mirroring the project charter):
//! - Every node/edge carries provenance and a confidence class. Nothing is
//!   silently "verified": structural facts are `Verified`, runtime sightings
//!   are `Observed`, heuristics and agent proposals are `Inferred`, and
//!   anything stale is `Historical`/`Unknown`.
//! - Every important relationship keeps `Evidence` (source + detail + time).
//! - Historical evidence is never destroyed when relationships change; edges
//!   carry `first_seen_gen`/`last_seen_gen` and a small evidence ring.
//! - The graph is incremental: per-file sync, rename awareness, retain-prune,
//!   and a versioned JSON cache. It never claims to represent the project
//!   when it is stale — callers compare `fs_generation`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

/// Version of the on-disk SIG cache layout.
pub const SIG_SCHEMA: u32 = 1;
/// Hard cap on stored edges; protects memory on pathological projects.
pub const MAX_EDGES: usize = 200_000;
/// Evidence entries retained per edge.
pub const MAX_EVIDENCE_PER_EDGE: usize = 8;
/// Cap on items returned by one impact/context query.
pub const MAX_IMPACT_ITEMS: usize = 500;
/// Cap on nodes expanded during one traversal.
pub const MAX_TRAVERSAL_NODES: usize = 5_000;
/// Cap on runtime edges retained (oldest `last_ms` evicted first).
pub const MAX_RUNTIME_EDGES: usize = 20_000;
/// Cap on unresolved-import records.
pub const MAX_UNRESOLVED: usize = 5_000;
/// Hard ceiling for caller-supplied traversal depth.
pub const MAX_TRAVERSAL_DEPTH: u32 = 12;
/// Cap on declared (manual/agent) nodes and edges.
pub const MAX_DECLARED_NODES: usize = 10_000;
pub const MAX_DECLARED_EDGES: usize = 20_000;
/// Cap on archived (historical) edges retained for relationship lifecycle.
pub const MAX_HISTORY_EDGES: usize = 50_000;

// ---------------------------------------------------------------------------
// Confidence, provenance, evidence
// ---------------------------------------------------------------------------

/// How strongly the graph stands behind a node or edge.
///
/// Ordered weakest → strongest: derived `Ord` makes `>` mean "more trusted",
/// which is what merging and confidence caps rely on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Confidence {
    /// Placeholder for relationships we know exist but cannot substantiate.
    Unknown,
    /// Was true at an earlier revision; kept for history, not asserted now.
    Historical,
    /// Reasonable inference (heuristic, name matching, agent proposal).
    Inferred,
    /// Seen at runtime (execution trace, telemetry).
    Observed,
    /// Directly observed fact (resolved import, parsed declaration, LSP answer).
    Verified,
}

impl Confidence {
    /// Default numeric score used by impact weighting.
    pub fn score(self) -> f32 {
        match self {
            Confidence::Verified => 1.0,
            Confidence::Observed => 0.9,
            Confidence::Inferred => 0.55,
            Confidence::Historical => 0.35,
            Confidence::Unknown => 0.15,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Confidence::Verified => "verified",
            Confidence::Observed => "observed",
            Confidence::Inferred => "inferred",
            Confidence::Historical => "historical",
            Confidence::Unknown => "unknown",
        }
    }
}

/// One piece of provenance for a node/edge assertion.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    /// `tree-sitter` | `lsp` | `runtime` | `git` | `heuristic` | `agent` | `manual`
    pub source: String,
    /// Human/machine-readable detail (specifier, line, trace id, ...).
    pub detail: String,
    pub at_ms: u64,
}

impl Evidence {
    pub fn new(source: &str, detail: impl Into<String>) -> Self {
        Evidence { source: source.to_string(), detail: detail.into(), at_ms: wonder_core::now_ms() }
    }
}

// ---------------------------------------------------------------------------
// Nodes and edges
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NodeKind {
    Workspace,
    /// A source file under analysis.
    File,
    /// A function/method/class/interface/type/enum/component declaration.
    /// The concrete kind is preserved in `symbol_kind`.
    Symbol,
    /// A functional area inferred from structure (directory/module cluster).
    Feature,
    /// An HTTP/RPC endpoint (declared or detected).
    Endpoint,
    /// A database schema/table/migration artefact.
    DataStore,
    /// A deployable/runtime service (declared or runtime-observed).
    Service,
    /// A domain or infrastructure event (declared or runtime-observed).
    Event,
    /// Anything else declared through the agent/manual API.
    Custom,
}

impl NodeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NodeKind::Workspace => "workspace",
            NodeKind::File => "file",
            NodeKind::Symbol => "symbol",
            NodeKind::Feature => "feature",
            NodeKind::Endpoint => "endpoint",
            NodeKind::DataStore => "dataStore",
            NodeKind::Service => "service",
            NodeKind::Event => "event",
            NodeKind::Custom => "custom",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "workspace" => NodeKind::Workspace,
            "file" => NodeKind::File,
            "symbol" => NodeKind::Symbol,
            "feature" => NodeKind::Feature,
            "endpoint" => NodeKind::Endpoint,
            "dataStore" | "datastore" => NodeKind::DataStore,
            "service" => NodeKind::Service,
            "event" => NodeKind::Event,
            "custom" => NodeKind::Custom,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigNode {
    /// Stable, content-derived id (`file:src/a.ts`, `symbol:src/a.ts:foo:12`,
    /// `feature:billing`, `service:api`). Never a bare counter.
    pub id: String,
    pub kind: NodeKind,
    pub name: String,
    /// Workspace-relative path for file/symbol nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
    /// For symbols: `function` | `class` | `interface` | `method` | ... (grammar text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_kind: Option<String>,
    /// For nested symbols: qualified display name (`Type::method`,
    /// `outer::inner`). `name` stays the raw declared name so symbol ids and
    /// usage-edge mapping remain stable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qualified_name: Option<String>,
    /// 1-based declaration line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(default)]
    pub exported: bool,
    /// Test file or test-named symbol (path/name heuristic, `Inferred`).
    #[serde(default)]
    pub is_test: bool,
    pub confidence: Confidence,
    /// Backend that asserted this node (`tree-sitter`, `heuristic`, `runtime`, ...).
    pub provenance: String,
    pub first_seen_gen: u64,
    pub last_seen_gen: u64,
    /// Small free-form bag for layer-specific facts (endpoint method, table name, ...).
    #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
    pub meta: serde_json::Value,
}

/// Which intelligence layer produced an edge. Drives replacement semantics:
/// the `Usage` layer is recomputed wholesale; `Structural` is per-file;
/// `Semantic`/`Runtime`/`Manual` accumulate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EdgeLayer {
    /// Directly parsed facts: imports, re-exports, contains, exports.
    Structural,
    /// Resolved symbol usages (calls/references/depends-on) from UsageIndex.
    Usage,
    /// Inferred or declared meaning: features, tests, agent proposals.
    Semantic,
    /// Runtime-observed interactions.
    Runtime,
    /// Explicitly asserted by a user/agent through the declare API.
    Manual,
}

impl EdgeLayer {
    pub fn as_str(self) -> &'static str {
        match self {
            EdgeLayer::Structural => "structural",
            EdgeLayer::Usage => "usage",
            EdgeLayer::Semantic => "semantic",
            EdgeLayer::Runtime => "runtime",
            EdgeLayer::Manual => "manual",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EdgeKind {
    /// Hierarchy: file→symbol, feature→file, workspace→feature.
    Contains,
    /// File→file resolved import (`import`, `require`, `use`, ...).
    Imports,
    /// File→file `export … from` / `export * from`.
    Reexports,
    /// File→symbol public surface (`export` declarations/aliases).
    Exports,
    /// Symbol→symbol or file→symbol call/reference resolved through bindings.
    Calls,
    References,
    /// Symbol→symbol "its body depends on" (transitive dependency hops).
    DependsOn,
    /// Test file/symbol → code under test.
    Tests,
    Implements,
    Extends,
    /// File/symbol → data store artefact.
    UsesData,
    /// Event producer → consumer / emitter → handler.
    Triggers,
    /// Runtime-observed call/interaction between services or service→file.
    RuntimeCalls,
    /// Runtime co-occurrence without a directional call.
    ObservedWith,
    /// Agent/user-declared relation of arbitrary meaning.
    Declared,
    /// Feature→feature aggregated dependency.
    Related,
}

impl EdgeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EdgeKind::Contains => "contains",
            EdgeKind::Imports => "imports",
            EdgeKind::Reexports => "reexports",
            EdgeKind::Exports => "exports",
            EdgeKind::Calls => "calls",
            EdgeKind::References => "references",
            EdgeKind::DependsOn => "dependsOn",
            EdgeKind::Tests => "tests",
            EdgeKind::Implements => "implements",
            EdgeKind::Extends => "extends",
            EdgeKind::UsesData => "usesData",
            EdgeKind::Triggers => "triggers",
            EdgeKind::RuntimeCalls => "runtimeCalls",
            EdgeKind::ObservedWith => "observedWith",
            EdgeKind::Declared => "declared",
            EdgeKind::Related => "related",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "contains" => EdgeKind::Contains,
            "imports" => EdgeKind::Imports,
            "reexports" => EdgeKind::Reexports,
            "exports" => EdgeKind::Exports,
            "calls" => EdgeKind::Calls,
            "references" => EdgeKind::References,
            "dependsOn" | "depends_on" => EdgeKind::DependsOn,
            "tests" => EdgeKind::Tests,
            "implements" => EdgeKind::Implements,
            "extends" => EdgeKind::Extends,
            "usesData" | "uses_data" => EdgeKind::UsesData,
            "triggers" => EdgeKind::Triggers,
            "runtimeCalls" | "runtime_calls" => EdgeKind::RuntimeCalls,
            "observedWith" | "observed_with" => EdgeKind::ObservedWith,
            "declared" => EdgeKind::Declared,
            "related" => EdgeKind::Related,
            _ => return None,
        })
    }
    /// Edge kinds traversed by impact/dependency analysis (both directions).
    /// `Contains`/`Exports` are hierarchy, not dependency — they are context,
    /// not impact paths.
    pub fn is_dependency(self) -> bool {
        matches!(
            self,
            EdgeKind::Imports
                | EdgeKind::Reexports
                | EdgeKind::Calls
                | EdgeKind::References
                | EdgeKind::DependsOn
                | EdgeKind::Tests
                | EdgeKind::Implements
                | EdgeKind::Extends
                | EdgeKind::UsesData
                | EdgeKind::Triggers
                | EdgeKind::RuntimeCalls
                | EdgeKind::ObservedWith
                | EdgeKind::Declared
                | EdgeKind::Related
        )
    }
    /// Per-hop weight multiplier for impact scoring.
    pub fn impact_weight(self) -> f32 {
        match self {
            EdgeKind::Calls | EdgeKind::RuntimeCalls => 1.0,
            EdgeKind::Imports | EdgeKind::Implements | EdgeKind::Extends | EdgeKind::UsesData => 0.9,
            EdgeKind::References | EdgeKind::Triggers => 0.8,
            EdgeKind::DependsOn | EdgeKind::Declared => 0.7,
            EdgeKind::Reexports => 0.6,
            EdgeKind::Tests | EdgeKind::ObservedWith => 0.5,
            EdgeKind::Related => 0.3,
            EdgeKind::Contains | EdgeKind::Exports => 0.1,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigEdge {
    pub from: String,
    pub to: String,
    pub kind: EdgeKind,
    pub layer: EdgeLayer,
    pub confidence: Confidence,
    /// Effective score in 0..=1 (max of contributing evidence classes,
    /// nudged by observation counts for runtime edges).
    pub score: f32,
    /// Backend/layer that asserted the edge.
    pub provenance: String,
    #[serde(default)]
    pub evidence: Vec<Evidence>,
    /// Short machine detail: import specifier, symbol name, trace id, ...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// Runtime observation counter (0 for non-runtime edges).
    #[serde(default)]
    pub observed_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ms: Option<u64>,
    pub first_seen_gen: u64,
    pub last_seen_gen: u64,
}

// ---------------------------------------------------------------------------
// Inputs (decoupled from wonder-code so the crate stays standalone)
// ---------------------------------------------------------------------------

/// One import/require/use statement resolved against the workspace.
#[derive(Debug, Clone)]
pub struct ImportInput {
    pub spec: String,
    /// `import` | `export-from` | `require` | `dynamic-import` | `use` | `mod` | `path`
    pub kind: &'static str,
    pub line: u32,
    /// Workspace-relative target when resolved; `None` = external/unresolved.
    pub resolved: Option<String>,
    /// Local names bound (for evidence detail).
    pub names: Vec<String>,
    /// True when the specifier *could* refer to a workspace file (local path,
    /// tsconfig alias, package export, cargo member). Only these are reported
    /// as unresolved when `resolved` is `None` — external packages are not.
    pub unresolved_candidate: bool,
    /// True when the import sits inside a test scope (in-file `#[cfg(test)]`
    /// module, test file, ...). Feeds `Tests` coverage edges.
    pub test_scope: bool,
}

/// One declared symbol (function/method/class/interface/type/...).
#[derive(Debug, Clone)]
pub struct SymbolInput {
    /// Raw declared name (`method`, `inner`). Stable id component.
    pub name: String,
    /// Qualified display name for nested items (`Type::method`,
    /// `outer::inner`). `None` for top-level declarations.
    pub qualified: Option<String>,
    pub kind: String,
    pub line: u32,
    pub end_line: u32,
    pub exported: bool,
    /// True when the symbol sits inside a test scope.
    pub test_scope: bool,
}

/// One export surface item (`export { a as b }`, `export const x`, ...).
#[derive(Debug, Clone)]
pub struct ExportInput {
    pub name: String,
    pub kind: String,
    pub local: Option<String>,
    pub line: u32,
}

/// Per-file structural facts, adapted from `wonder_code::FileFacts`.
#[derive(Debug, Clone, Default)]
pub struct FileFactsInput {
    pub imports: Vec<ImportInput>,
    pub exports: Vec<ExportInput>,
    pub symbols: Vec<SymbolInput>,
    /// True when extraction hit the per-file item cap — the file's symbol/
    /// import lists are incomplete and must be disclosed as such.
    pub truncated: bool,
}

/// A resolved symbol-usage edge produced by `wonder-code`'s UsageIndex.
#[derive(Debug, Clone)]
pub struct UsageEdgeInput {
    /// Source: `symbol:{rel}:{name}:{line}` when the ref sits inside a symbol,
    /// else `file:{rel}`.
    pub from: String,
    /// Target symbol node id.
    pub to: String,
    pub kind: EdgeKind,
    /// `true` when the match is a name-level guess (namespace/star/glob).
    pub estimated: bool,
    /// How the reference was bound (`import`, `reexport`, `namespace`, ...).
    pub via: String,
    pub line: u32,
}

/// One runtime observation to ingest.
#[derive(Debug, Clone)]
pub struct RuntimeEvent {
    /// Emitting service/component name (`api`, `worker`, ...).
    pub service: String,
    /// Operation name (`GET /users`, `process-order`, ...).
    pub operation: String,
    /// Optional callee service name → `RuntimeCalls` edge between services.
    pub target_service: Option<String>,
    /// Optional workspace file the operation maps to → edge to `file:` node.
    pub target_path: Option<String>,
    /// Optional domain event name → `Event` node + `Triggers` edge.
    pub event: Option<String>,
    /// Free-form kind tag stored as evidence (`http`, `queue`, `db`, ...).
    pub kind: Option<String>,
    pub at_ms: Option<u64>,
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct EdgeKey {
    from: String,
    to: String,
    kind: EdgeKind,
}

impl EdgeKey {
    fn new(from: &str, to: &str, kind: EdgeKind) -> Self {
        EdgeKey { from: from.to_string(), to: to.to_string(), kind }
    }
}

impl PartialEq for EdgeKey {
    fn eq(&self, o: &Self) -> bool {
        self.from == o.from && self.to == o.to && self.kind == o.kind
    }
}
impl Eq for EdgeKey {}
impl std::hash::Hash for EdgeKey {
    fn hash<H: std::hash::Hasher>(&self, h: &mut H) {
        self.from.hash(h);
        self.to.hash(h);
        self.kind.hash(h);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnresolvedImport {
    pub file: String,
    pub spec: String,
    pub kind: String,
    pub line: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SigStats {
    pub nodes: usize,
    pub edges: usize,
    pub files: usize,
    pub symbols: usize,
    pub features: usize,
    pub services: usize,
    pub events: usize,
    pub endpoints: usize,
    pub data_stores: usize,
    pub tests: usize,
    pub unresolved_imports: usize,
    pub runtime_edges: usize,
    pub generation: u64,
    pub fs_generation: u64,
    pub truncated_edges: bool,
    /// Files seen by the scan but not analysed (oversized/unsupported).
    #[serde(default)]
    pub skipped_files: usize,
    /// Files whose extraction hit item caps — partial symbol/import data.
    #[serde(default)]
    pub truncated_files: usize,
    /// Edges retired by relationship changes, retained as history.
    #[serde(default)]
    pub historical_edges: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyIssue {
    pub level: String, // "error" | "warn" | "info"
    pub code: String,
    pub message: String,
    /// Node/edge ids involved, when applicable.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subjects: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyReport {
    pub schema: u32,
    pub generation: u64,
    /// Filesystem-graph generation the SIG was last synced against.
    pub fs_generation: u64,
    /// Filesystem-graph generation reported by the caller right now.
    pub current_fs_generation: u64,
    /// True when SIG was synced against an older fs generation — it may be
    /// stale and must not be treated as authoritative.
    pub stale: bool,
    pub nodes: usize,
    pub edges: usize,
    pub dangling_edges: usize,
    pub duplicate_edges: usize,
    pub orphan_files: usize,
    pub unresolved_imports: usize,
    pub issues: Vec<VerifyIssue>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraversalItem {
    pub node_id: String,
    pub kind: NodeKind,
    pub name: String,
    pub rel_path: Option<String>,
    /// BFS depth from the seed (1 = direct neighbour).
    pub depth: u32,
    /// Best path score found (0..=1).
    pub score: f32,
    /// Weakest confidence along the best path (weakest-link propagation).
    pub min_confidence: Confidence,
    /// Node-id path from seed to this node.
    pub path: Vec<String>,
    /// Edge kinds traversed along the best path.
    pub edge_kinds: Vec<EdgeKind>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraversalResult {
    pub direction: String,
    pub seeds: Vec<String>,
    pub items: Vec<TraversalItem>,
    pub total: usize,
    pub truncated: bool,
    /// Nodes expanded — bounded by MAX_TRAVERSAL_NODES.
    pub expansions: usize,
    pub max_depth_reached: u32,
    pub revision: u64,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImpactItem {
    pub node_id: String,
    pub kind: NodeKind,
    pub name: String,
    pub rel_path: Option<String>,
    pub symbol_kind: Option<String>,
    pub is_test: bool,
    pub depth: u32,
    pub score: f32,
    /// Strongest single-hop confidence along the best path.
    pub min_confidence: Confidence,
    pub path: Vec<String>,
    pub edge_kinds: Vec<EdgeKind>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImpactReport {
    pub seeds: Vec<String>,
    pub direction: String,
    pub items: Vec<ImpactItem>,
    /// Distinct affected files (rel paths).
    pub affected_files: Vec<String>,
    /// Distinct affected symbols (`file::name`).
    pub affected_symbols: Vec<String>,
    /// Test nodes reachable from the seeds (what verifies the change).
    pub related_tests: Vec<ImpactItem>,
    /// Files with no detected test coverage among the affected set.
    pub untested_files: Vec<String>,
    pub risk: RiskAssessment,
    pub total: usize,
    pub truncated: bool,
    pub revision: u64,
    pub fs_generation: u64,
    /// Honest caveats: what this analysis cannot see.
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RiskAssessment {
    /// 0.0 (trivial) .. 1.0 (severe).
    pub score: f32,
    pub level: String, // "low" | "medium" | "high"
    pub factors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContextResult {
    pub center: String,
    pub hops: u32,
    pub nodes: Vec<SigNode>,
    pub edges: Vec<SigEdge>,
    pub truncated: bool,
    pub revision: u64,
    pub limitations: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PathResult {
    pub from: String,
    pub to: String,
    /// Alternating node/edge description: [from, edge-desc, node, ...].
    pub steps: Vec<String>,
    pub found: bool,
    pub depth: u32,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EvidenceReport {
    pub subject: String,
    pub node: Option<SigNode>,
    pub edges: Vec<SigEdge>,
    pub revision: u64,
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Follow edges against their direction (who depends on me).
    Dependents,
    /// Follow edges along their direction (what I depend on).
    Dependencies,
    Both,
}

#[derive(Debug, Clone)]
pub struct TraverseOptions {
    pub direction: Direction,
    pub max_depth: u32,
    pub max_items: usize,
    /// Restrict to these edge kinds; empty = all dependency kinds.
    pub edge_kinds: Vec<EdgeKind>,
    /// Minimum edge score to traverse.
    pub min_score: f32,
    /// Include Inferred/Historical/Unknown edges (default true; false keeps
    /// only Verified+Observed).
    pub include_low_confidence: bool,
    /// When set, Runtime-layer edges whose `last_ms` is older than this many
    /// milliseconds are not traversed (runtime evidence TTL).
    pub max_runtime_age_ms: Option<u64>,
}

impl Default for TraverseOptions {
    fn default() -> Self {
        TraverseOptions {
            direction: Direction::Dependents,
            max_depth: 4,
            max_items: MAX_IMPACT_ITEMS,
            edge_kinds: vec![],
            min_score: 0.0,
            include_low_confidence: true,
            max_runtime_age_ms: None,
        }
    }
}

// ---------------------------------------------------------------------------
// SigGraph
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub struct SigGraph {
    pub schema: u32,
    pub root_name: String,
    /// SIG mutation revision — bumps on every graph change.
    pub generation: u64,
    /// Filesystem-graph generation this SIG was last synced against.
    pub fs_generation: u64,
    nodes: HashMap<String, SigNode>,
    edges: HashMap<EdgeKey, SigEdge>,
    out_adj: HashMap<String, Vec<EdgeKey>>,
    in_adj: HashMap<String, Vec<EdgeKey>>,
    /// rel_path -> node ids belonging to that file (file node + symbols).
    file_members: HashMap<String, Vec<String>>,
    /// Local-spec imports that did not resolve (kept for diagnostics).
    unresolved: BTreeMap<String, UnresolvedImport>, // key: file\x1fspec\x1fline
    /// rel_path -> reason for files the scan saw but SIG cannot analyse
    /// (`oversized`, `unsupported-language`, ...). Best-effort disclosure.
    skipped: BTreeMap<String, String>,
    /// rel -> (line, resolved target) for imports inside test scopes. Collected
    /// during dependency sync; consumed by `rebuild_derived_edges`.
    test_imports: HashMap<String, Vec<(u32, String)>>,
    /// Edges retired because the underlying relationship changed (per-file
    /// resyncs, explicit removals, node deletions). Wholesale layer rebuilds
    /// (usage/derived recompute) do NOT retire — they are derived views, not
    /// lifecycle events. Bounded; never traversed.
    history: HashMap<EdgeKey, SigEdge>,
    /// Set when the edge cap rejected inserts during the last mutation.
    pub truncated_edges: bool,
    /// Declared (manual/agent) node ids, for cap accounting.
    declared_nodes: usize,
    declared_edges: usize,
}

// Custom serde: skip adjacency, rebuild on load.
#[derive(Serialize, Deserialize)]
struct SigGraphSerde {
    schema: u32,
    root_name: String,
    generation: u64,
    fs_generation: u64,
    nodes: HashMap<String, SigNode>,
    edges: Vec<SigEdge>,
    file_members: HashMap<String, Vec<String>>,
    unresolved: Vec<UnresolvedImport>,
    #[serde(default)]
    skipped: Vec<(String, String)>,
    #[serde(default)]
    history: Vec<SigEdge>,
    truncated_edges: bool,
}

impl Serialize for SigGraph {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let edges: Vec<SigEdge> = self.edges.values().cloned().collect();
        SigGraphSerde {
            schema: self.schema,
            root_name: self.root_name.clone(),
            generation: self.generation,
            fs_generation: self.fs_generation,
            nodes: self.nodes.clone(),
            edges,
            file_members: self.file_members.clone(),
            unresolved: self.unresolved.values().cloned().collect(),
            skipped: self.skipped.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            history: self.history.values().cloned().collect(),
            truncated_edges: self.truncated_edges,
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for SigGraph {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = SigGraphSerde::deserialize(d)?;
        let mut g = SigGraph {
            schema: s.schema,
            root_name: s.root_name,
            generation: s.generation,
            fs_generation: s.fs_generation,
            nodes: s.nodes,
            edges: HashMap::new(),
            out_adj: HashMap::new(),
            in_adj: HashMap::new(),
            file_members: s.file_members,
            unresolved: s.unresolved.into_iter().map(|u| (format!("{}\u{1f}{}\u{1f}{}", u.file, u.spec, u.line), u)).collect(),
            skipped: s.skipped.into_iter().collect(),
            test_imports: HashMap::new(), // rebuilt on next dependency sync
            history: s
                .history
                .into_iter()
                .map(|e| (EdgeKey::new(&e.from, &e.to, e.kind), e))
                .collect(),
            truncated_edges: s.truncated_edges,
            declared_nodes: 0,
            declared_edges: 0,
        };
        for e in s.edges {
            let key = EdgeKey::new(&e.from, &e.to, e.kind);
            g.insert_edge_indexed(key, e);
        }
        g.recount_declared();
        Ok(g)
    }
}

// ---------------------------------------------------------------------------
// Id helpers
// ---------------------------------------------------------------------------

pub fn file_node_id(rel: &str) -> String {
    format!("file:{rel}")
}
pub fn symbol_node_id(rel: &str, name: &str, line: u32) -> String {
    format!("symbol:{rel}:{name}:{line}")
}
pub fn feature_node_id(name: &str) -> String {
    format!("feature:{}", slug(name))
}
pub fn service_node_id(name: &str) -> String {
    format!("service:{}", slug(name))
}
pub fn event_node_id(name: &str) -> String {
    format!("event:{}", slug(name))
}
pub fn endpoint_node_id(method: &str, path: &str) -> String {
    format!("endpoint:{}:{}", method.to_uppercase(), path)
}
pub fn datastore_node_id(name: &str) -> String {
    format!("datastore:{}", slug(name))
}

/// Lowercase, filesystem-safe slug for derived node ids.
pub fn slug(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last_dash = true;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "unnamed".to_string()
    } else {
        out
    }
}

fn base_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

/// Heuristic test detection: `test`/`tests`/`__tests__` path segments,
/// `*.test.*`, `*.spec.*`, `test_*`, `*_test.*` names. Inferred, not verified.
pub fn looks_like_test(rel: &str, name: &str) -> bool {
    let lower = rel.to_lowercase();
    if lower.split('/').any(|seg| matches!(seg, "test" | "tests" | "__tests__" | "spec" | "specs")) {
        return true;
    }
    let n = name.to_lowercase();
    n.contains(".test.") || n.contains(".spec.") || n.starts_with("test_") || n.ends_with("_test.rs") || n == "test.rs" || n == "tests.rs"
}

// ---------------------------------------------------------------------------
// Impl
// ---------------------------------------------------------------------------

impl SigGraph {
    pub fn new(root_name: &str) -> Self {
        let mut g = SigGraph {
            schema: SIG_SCHEMA,
            root_name: root_name.to_string(),
            generation: 0,
            fs_generation: 0,
            nodes: HashMap::new(),
            edges: HashMap::new(),
            out_adj: HashMap::new(),
            in_adj: HashMap::new(),
            file_members: HashMap::new(),
            unresolved: BTreeMap::new(),
            skipped: BTreeMap::new(),
            test_imports: HashMap::new(),
            history: HashMap::new(),
            truncated_edges: false,
            declared_nodes: 0,
            declared_edges: 0,
        };
        g.upsert_node(SigNode {
            id: "ws:root".to_string(),
            kind: NodeKind::Workspace,
            name: root_name.to_string(),
            rel_path: None,
            symbol_kind: None,
            qualified_name: None,
            line: None,
            end_line: None,
            exported: false,
            is_test: false,
            confidence: Confidence::Verified,
            provenance: "engine".into(),
            first_seen_gen: 0,
            last_seen_gen: 0,
            meta: serde_json::Value::Null,
        });
        g
    }

    fn touch(&mut self) {
        self.generation += 1;
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }
    pub fn edge_count(&self) -> usize {
        self.edges.len()
    }
    pub fn node(&self, id: &str) -> Option<&SigNode> {
        self.nodes.get(id)
    }
    pub fn nodes(&self) -> impl Iterator<Item = &SigNode> {
        self.nodes.values()
    }
    pub fn edge(&self, from: &str, to: &str, kind: EdgeKind) -> Option<&SigEdge> {
        self.edges.get(&EdgeKey::new(from, to, kind))
    }
    pub fn edges(&self) -> impl Iterator<Item = &SigEdge> {
        self.edges.values()
    }

    /// Record the filesystem generation this SIG now reflects.
    pub fn note_fs_generation(&mut self, gen: u64) {
        self.fs_generation = gen;
    }

    fn recount_declared(&mut self) {
        self.declared_nodes = self
            .nodes
            .values()
            .filter(|n| matches!(n.kind, NodeKind::Endpoint | NodeKind::DataStore | NodeKind::Service | NodeKind::Event | NodeKind::Custom))
            .count();
        self.declared_edges = self
            .edges
            .values()
            .filter(|e| matches!(e.layer, EdgeLayer::Manual | EdgeLayer::Semantic) || e.provenance == "agent")
            .count();
    }

    // ---- node mutation ----

    /// Insert or update a node. Existing nodes keep `first_seen_gen`; a
    /// stronger incoming confidence upgrades the stored one.
    pub fn upsert_node(&mut self, mut node: SigNode) -> bool {
        if let Some(old) = self.nodes.get(&node.id) {
            node.first_seen_gen = old.first_seen_gen;
            if node.confidence < old.confidence {
                node.confidence = old.confidence;
            }
            node.last_seen_gen = self.generation;
            self.nodes.insert(node.id.clone(), node);
            return true;
        }
        node.last_seen_gen = self.generation;
        let is_declared_kind = matches!(
            node.kind,
            NodeKind::Endpoint | NodeKind::DataStore | NodeKind::Service | NodeKind::Event | NodeKind::Custom
        );
        if is_declared_kind {
            self.declared_nodes += 1;
        }
        self.nodes.insert(node.id.clone(), node);
        true
    }

    /// Remove a node and every incident edge. Returns true when it existed.
    pub fn remove_node(&mut self, id: &str) -> bool {
        if self.nodes.remove(id).is_none() {
            return false;
        }
        self.touch();
        let incident: Vec<EdgeKey> = self
            .out_adj
            .get(id)
            .map(|v| v.clone())
            .unwrap_or_default()
            .into_iter()
            .chain(self.in_adj.get(id).map(|v| v.clone()).unwrap_or_default())
            .collect();
        for k in incident {
            self.remove_edge_key_recorded(&k);
        }
        self.out_adj.remove(id);
        self.in_adj.remove(id);
        true
    }

    // ---- edge mutation ----

    fn insert_edge_indexed(&mut self, key: EdgeKey, edge: SigEdge) {
        // A live edge supersedes any archived copy of the same relationship.
        self.history.remove(&key);
        self.out_adj.entry(edge.from.clone()).or_default().push(key.clone());
        self.in_adj.entry(edge.to.clone()).or_default().push(key.clone());
        self.edges.insert(key, edge);
    }

    /// Add or merge an edge. Merging keeps the strongest confidence, unions
    /// evidence (deduped, capped), and accumulates runtime counters. Returns
    /// true when the edge is new.
    pub fn add_edge(
        &mut self,
        from: &str,
        to: &str,
        kind: EdgeKind,
        layer: EdgeLayer,
        confidence: Confidence,
        provenance: &str,
        evidence: Vec<Evidence>,
        via: Option<String>,
    ) -> bool {
        if from == to && !matches!(kind, EdgeKind::ObservedWith) {
            return false; // self-loops carry no dependency information
        }
        if !self.nodes.contains_key(from) || !self.nodes.contains_key(to) {
            return false; // never create dangling edges silently
        }
        let key = EdgeKey::new(from, to, kind);
        if let Some(e) = self.edges.get_mut(&key) {
            // Merge: strongest confidence wins; evidence unions; runtime
            // counters accumulate.
            if confidence > e.confidence {
                e.confidence = confidence;
            }
            if e.score < confidence.score() {
                e.score = confidence.score();
            }
            for ev in evidence {
                if !e.evidence.contains(&ev) {
                    if e.evidence.len() < MAX_EVIDENCE_PER_EDGE {
                        e.evidence.push(ev);
                    }
                }
            }
            if e.via.is_none() {
                e.via = via;
            }
            e.last_seen_gen = self.generation;
            if e.provenance != provenance && e.provenance != "merged" {
                e.provenance = "merged".to_string();
            }
            return false;
        }
        if self.edges.len() >= MAX_EDGES {
            self.truncated_edges = true;
            return false;
        }
        self.insert_edge_indexed(
            key,
            SigEdge {
                from: from.to_string(),
                to: to.to_string(),
                kind,
                layer,
                confidence,
                score: confidence.score(),
                provenance: provenance.to_string(),
                evidence: evidence.into_iter().take(MAX_EVIDENCE_PER_EDGE).collect(),
                via,
                observed_count: 0,
                first_ms: None,
                last_ms: None,
                first_seen_gen: self.generation,
                last_seen_gen: self.generation,
            },
        );
        if matches!(layer, EdgeLayer::Manual | EdgeLayer::Semantic) {
            self.declared_edges += 1;
        }
        true
    }

    fn remove_edge_key(&mut self, key: &EdgeKey) {
        if let Some(e) = self.edges.remove(key) {
            if matches!(e.layer, EdgeLayer::Manual | EdgeLayer::Semantic) {
                self.declared_edges = self.declared_edges.saturating_sub(1);
            }
            if let Some(v) = self.out_adj.get_mut(&e.from) {
                v.retain(|k| k != key);
            }
            if let Some(v) = self.in_adj.get_mut(&e.to) {
                v.retain(|k| k != key);
            }
        }
    }

    /// Remove an edge and archive it in `history` — used when a *relationship*
    /// changed (per-file resync, node deletion, explicit removal), NOT for
    /// wholesale derived-layer rebuilds.
    fn remove_edge_key_recorded(&mut self, key: &EdgeKey) {
        if let Some(e) = self.edges.get(key).cloned() {
            self.archive_edge(e);
        }
        self.remove_edge_key(key);
    }

    /// Retain a retired edge as historical evidence. Bounded; re-adding the
    /// same edge live clears the archive entry (see `insert_edge_indexed`).
    fn archive_edge(&mut self, mut e: SigEdge) {
        if self.history.len() >= MAX_HISTORY_EDGES {
            // Evict the oldest by last_seen_gen.
            if let Some(oldest) = self
                .history
                .iter()
                .min_by_key(|(_, he)| he.last_seen_gen)
                .map(|(k, _)| k.clone())
            {
                self.history.remove(&oldest);
            }
        }
        e.confidence = Confidence::Historical;
        e.score = Confidence::Historical.score();
        self.history.insert(EdgeKey::new(&e.from, &e.to, e.kind), e);
    }

    /// Edges retired by relationship changes, newest first. Never traversed —
    /// historical evidence only.
    pub fn historical_edges(&self) -> Vec<&SigEdge> {
        let mut v: Vec<&SigEdge> = self.history.values().collect();
        v.sort_by_key(|e| std::cmp::Reverse(e.last_seen_gen));
        v
    }

    pub fn remove_edge(&mut self, from: &str, to: &str, kind: EdgeKind) {
        let key = EdgeKey::new(from, to, kind);
        if self.edges.contains_key(&key) {
            self.touch();
            self.remove_edge_key_recorded(&key);
        }
    }

    /// Remove every edge in a layer (used to recompute the Usage layer).
    pub fn clear_layer(&mut self, layer: EdgeLayer) {
        let keys: Vec<EdgeKey> = self
            .edges
            .iter()
            .filter(|(_, e)| e.layer == layer)
            .map(|(k, _)| EdgeKey::new(&k.from, &k.to, k.kind))
            .collect();
        if keys.is_empty() {
            return;
        }
        self.touch();
        for k in keys {
            self.remove_edge_key(&k);
        }
    }

    /// Remove all edges of specific kinds within a layer.
    pub fn clear_layer_kinds(&mut self, layer: EdgeLayer, kinds: &[EdgeKind]) {
        let keys: Vec<EdgeKey> = self
            .edges
            .iter()
            .filter(|(_, e)| e.layer == layer && kinds.contains(&e.kind))
            .map(|(k, _)| EdgeKey::new(&k.from, &k.to, k.kind))
            .collect();
        if keys.is_empty() {
            return;
        }
        self.touch();
        for k in keys {
            self.remove_edge_key(&k);
        }
    }

    // ---- structural sync ----

    /// Sync one analysed file: file node, symbol nodes, contains/exports edges,
    /// resolved import edges, feature membership. Idempotent; safe to call on
    /// every parse. `lang` is a provenance label (`typescript`, `rust`, ...).
    pub fn sync_file(&mut self, rel: &str, lang: &str, facts: &FileFactsInput) {
        self.touch();
        let fid = file_node_id(rel);
        let name = base_name(rel).to_string();
        let is_test = looks_like_test(rel, &name);
        self.upsert_node(SigNode {
            id: fid.clone(),
            kind: NodeKind::File,
            name,
            rel_path: Some(rel.to_string()),
            symbol_kind: None,
            qualified_name: None,
            line: None,
            end_line: None,
            exported: false,
            is_test,
            confidence: Confidence::Verified,
            provenance: "tree-sitter".into(),
            first_seen_gen: 0,
            last_seen_gen: 0,
            meta: serde_json::json!({ "language": lang, "truncated": facts.truncated }),
        });
        // A successfully analysed file is no longer "skipped".
        self.skipped.remove(rel);

        // Drop this file's previous symbol nodes + their edges, then re-add.
        let old_members: Vec<String> = self
            .file_members
            .get(rel)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|id| id.starts_with("symbol:"))
            .collect();
        for id in old_members {
            self.remove_node(&id);
        }

        let mut members = vec![fid.clone()];
        let ev = || vec![Evidence::new("tree-sitter", format!("{rel}"))];

        for s in &facts.symbols {
            let sid = symbol_node_id(rel, &s.name, s.line);
            self.upsert_node(SigNode {
                id: sid.clone(),
                kind: NodeKind::Symbol,
                name: s.name.clone(),
                rel_path: Some(rel.to_string()),
                symbol_kind: Some(s.kind.clone()),
                qualified_name: s.qualified.clone(),
                line: Some(s.line),
                end_line: Some(s.end_line),
                exported: s.exported,
                is_test: is_test || s.test_scope || s.name.starts_with("test_") || s.kind.contains("test"),
                confidence: Confidence::Verified,
                provenance: "tree-sitter".into(),
                first_seen_gen: 0,
                last_seen_gen: 0,
                meta: serde_json::Value::Null,
            });
            members.push(sid.clone());
            self.add_edge(&fid, &sid, EdgeKind::Contains, EdgeLayer::Structural, Confidence::Verified, "tree-sitter", ev(), Some(format!("line {}", s.line)));
        }

        // Export surface: file -[exports]-> symbol node (created when the
        // export has no matching declaration, e.g. `export { a as b }`).
        for e in &facts.exports {
            if e.name == "*" {
                continue;
            }
            let local = e.local.clone().unwrap_or_else(|| e.name.clone());
            // Prefer an existing symbol node for the local name in this file.
            let sid = self
                .file_members
                .get(rel)
                .map(|ms| {
                    ms.iter()
                        .filter(|id| id.starts_with("symbol:"))
                        .find(|id| {
                            self.nodes
                                .get(*id)
                                .map(|n| n.name == local || n.name == e.name)
                                .unwrap_or(false)
                        })
                        .cloned()
                })
                .flatten()
                .unwrap_or_else(|| symbol_node_id(rel, &e.name, e.line));
            if !self.nodes.contains_key(&sid) {
                self.upsert_node(SigNode {
                    id: sid.clone(),
                    kind: NodeKind::Symbol,
                    name: e.name.clone(),
                    rel_path: Some(rel.to_string()),
                    symbol_kind: Some("export".into()),
                    qualified_name: None,
                    line: Some(e.line),
                    end_line: None,
                    exported: true,
                    is_test,
                    confidence: Confidence::Verified,
                    provenance: "tree-sitter".into(),
                    first_seen_gen: 0,
                    last_seen_gen: 0,
                    meta: serde_json::Value::Null,
                });
                members.push(sid.clone());
                self.add_edge(&fid, &sid, EdgeKind::Contains, EdgeLayer::Structural, Confidence::Verified, "tree-sitter", ev(), Some(format!("export line {}", e.line)));
            }
            if let Some(n) = self.nodes.get_mut(&sid) {
                n.exported = true;
            }
            self.add_edge(&fid, &sid, EdgeKind::Exports, EdgeLayer::Structural, Confidence::Verified, "tree-sitter", ev(), Some(e.kind.to_string()));
        }

        // Imports → file-level edges when facts already carry resolutions
        // (direct API callers). The engine path feeds unresolved facts here and
        // re-syncs via `sync_file_dependencies` after resolution — unresolved
        // accounting lives there only, so resolved imports are never reported
        // unresolved.
        let file_is_test = is_test;
        let mut test_targets: Vec<(u32, String)> = Vec::new();
        for imp in &facts.imports {
            let kind = if imp.kind == "export-from" { EdgeKind::Reexports } else { EdgeKind::Imports };
            if let Some(target) = &imp.resolved {
                if target == rel {
                    continue;
                }
                let tid = file_node_id(target);
                if self.nodes.contains_key(&tid) {
                    let detail = if imp.names.is_empty() {
                        imp.spec.clone()
                    } else {
                        format!("{} ({})", imp.spec, imp.names.join(", "))
                    };
                    self.add_edge(
                        &fid,
                        &tid,
                        kind,
                        EdgeLayer::Structural,
                        Confidence::Verified,
                        "tree-sitter",
                        vec![Evidence::new("tree-sitter", format!("{rel}:{} {detail}", imp.line))],
                        Some(imp.spec.clone()),
                    );
                }
                if imp.test_scope || file_is_test {
                    test_targets.push((imp.line, target.clone()));
                }
            }
        }
        self.test_imports.remove(rel);
        if !test_targets.is_empty() {
            test_targets.sort();
            test_targets.dedup();
            self.test_imports.insert(rel.to_string(), test_targets);
        }

        self.file_members.insert(rel.to_string(), members);

        // Feature membership (heuristic semantic layer).
        self.sync_feature_for(rel);
    }

    /// Replace only the dependency edges (imports/reexports) of one file —
    /// used after global re-resolution without reparsing. This is the ONLY
    /// place unresolved imports are recorded: `imports` must carry POST-
    /// resolution facts (`resolved` set, `unresolved_candidate` marking specs
    /// that could refer to workspace files).
    pub fn sync_file_dependencies(&mut self, rel: &str, imports: &[ImportInput]) {
        let fid = file_node_id(rel);
        if !self.nodes.contains_key(&fid) {
            return;
        }
        self.clear_file_dependency_edges(rel);
        self.clear_file_unresolved(rel);
        self.test_imports.remove(rel);

        let file_is_test = looks_like_test(rel, &base_name(rel));
        let mut test_targets: Vec<(u32, String)> = Vec::new();
        let mut unresolved_count = 0usize;
        for imp in imports {
            let kind = if imp.kind == "export-from" { EdgeKind::Reexports } else { EdgeKind::Imports };
            match &imp.resolved {
                Some(target) if target != rel => {
                    let tid = file_node_id(target);
                    if self.nodes.contains_key(&tid) {
                        self.add_edge(
                            &fid,
                            &tid,
                            kind,
                            EdgeLayer::Structural,
                            Confidence::Verified,
                            "tree-sitter",
                            vec![Evidence::new("tree-sitter", format!("{rel}:{} {}", imp.line, imp.spec))],
                            Some(imp.spec.clone()),
                        );
                    }
                    if imp.test_scope || file_is_test {
                        test_targets.push((imp.line, target.clone()));
                    }
                }
                _ => {
                    if imp.unresolved_candidate && unresolved_count < MAX_UNRESOLVED {
                        unresolved_count += 1;
                        let u = UnresolvedImport {
                            file: rel.to_string(),
                            spec: imp.spec.clone(),
                            kind: imp.kind.to_string(),
                            line: imp.line,
                        };
                        let key = format!("{}\u{1f}{}\u{1f}{}", u.file, u.spec, u.line);
                        self.unresolved.insert(key, u);
                    }
                }
            }
        }
        if !test_targets.is_empty() {
            test_targets.sort();
            test_targets.dedup();
            self.test_imports.insert(rel.to_string(), test_targets);
        }
        self.touch();
    }

    fn clear_file_unresolved(&mut self, rel: &str) {
        let prefix = format!("{rel}\u{1f}");
        let stale: Vec<String> = self
            .unresolved
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .cloned()
            .collect();
        for k in stale {
            self.unresolved.remove(&k);
        }
    }

    /// Mark a file the scan saw but SIG could not analyse (oversized,
    /// unsupported language). Cleared automatically when the file syncs.
    pub fn note_file_skipped(&mut self, rel: &str, reason: &str) {
        self.skipped.insert(rel.to_string(), reason.to_string());
    }

    /// Node ids belonging to a file (file node + its symbols).
    pub fn file_members(&self, rel: &str) -> &[String] {
        self.file_members.get(rel).map(Vec::as_slice).unwrap_or(&[])
    }

    /// All files seen but not analysed, with the reason.
    pub fn skipped_files(&self) -> &BTreeMap<String, String> {
        &self.skipped
    }

    fn clear_file_dependency_edges(&mut self, rel: &str) {
        let fid = file_node_id(rel);
        let keys: Vec<EdgeKey> = self
            .out_adj
            .get(&fid)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|k| matches!(k.kind, EdgeKind::Imports | EdgeKind::Reexports))
            .collect();
        for k in keys {
            self.remove_edge_key_recorded(&k);
        }
    }

    /// Remove a file and everything derived from it.
    pub fn remove_file(&mut self, rel: &str) {
        let fid = file_node_id(rel);
        if !self.nodes.contains_key(&fid) && !self.file_members.contains_key(rel) {
            return;
        }
        self.touch();
        let members: Vec<String> = self
            .file_members
            .remove(rel)
            .unwrap_or_default();
        for id in members {
            self.remove_node(&id);
        }
        self.remove_node(&fid);
        self.clear_file_unresolved(rel);
        self.test_imports.remove(rel);
        self.skipped.remove(rel);
    }

    /// Rewrite all ids/paths when `old` is renamed to `new` (fs-level rename).
    /// Node identity is preserved so history/evidence survives the move.
    pub fn rename_file(&mut self, old: &str, new: &str) {
        if old == new {
            return;
        }
        self.touch();
        // Collect member ids first (they embed the old rel path).
        let members: Vec<String> = self.file_members.remove(old).unwrap_or_default();
        let mut id_map: HashMap<String, String> = HashMap::new();
        id_map.insert(file_node_id(old), file_node_id(new));
        for id in &members {
            if let Some(n) = self.nodes.get(id) {
                let nid = match n.kind {
                    NodeKind::File => file_node_id(new),
                    NodeKind::Symbol => {
                        // symbol:{rel}:{name}:{line}
                        let rest = id.strip_prefix("symbol:").unwrap_or(id);
                        let mut parts = rest.splitn(3, ':');
                        let _old_rel = parts.next();
                        let name = parts.next().unwrap_or("");
                        let line = parts.next().unwrap_or("0");
                        format!("symbol:{new}:{name}:{line}")
                    }
                    _ => id.clone(),
                };
                id_map.insert(id.clone(), nid);
            }
        }
        // Rewrite node ids + rel_paths (nodes are keyed by OLD ids).
        for (oid, nid) in &id_map {
            if let Some(mut n) = self.nodes.remove(oid) {
                n.id = nid.clone();
                if let Some(rp) = &mut n.rel_path {
                    if rp == old {
                        *rp = new.to_string();
                    } else if let Some(rest) = rp.strip_prefix(&format!("{old}/")) {
                        *rp = format!("{new}/{rest}");
                    }
                }
                if n.kind == NodeKind::File {
                    n.name = base_name(new).to_string();
                    n.is_test = looks_like_test(new, &n.name);
                }
                self.nodes.insert(nid.clone(), n);
            }
        }
        // Rewrite edge endpoints.
        let mut new_edges: Vec<(EdgeKey, SigEdge)> = Vec::new();
        let old_keys: Vec<EdgeKey> = self.edges.keys().map(|k| EdgeKey::new(&k.from, &k.to, k.kind)).collect();
        for k in old_keys {
            if let Some(mut e) = self.edges.remove(&k) {
                if let Some(nf) = id_map.get(&e.from) {
                    e.from = nf.clone();
                }
                if let Some(nt) = id_map.get(&e.to) {
                    e.to = nt.clone();
                }
                new_edges.push((EdgeKey::new(&e.from, &e.to, e.kind), e));
            }
        }
        self.out_adj.clear();
        self.in_adj.clear();
        for (k, e) in new_edges {
            self.insert_edge_indexed(k, e);
        }
        // file_members: re-key under new path with mapped member ids.
        let new_members: Vec<String> = id_map
            .values()
            .filter(|id| id.starts_with("symbol:") || id.starts_with("file:"))
            .cloned()
            .collect();
        self.file_members.insert(new.to_string(), new_members);
        // Unresolved records for the old path move too.
        let uprefix = format!("{old}\u{1f}");
        let mut moved_u: Vec<UnresolvedImport> = Vec::new();
        let stale: Vec<String> = self
            .unresolved
            .keys()
            .filter(|k| k.starts_with(&uprefix))
            .cloned()
            .collect();
        for k in stale {
            if let Some(u) = self.unresolved.remove(&k) {
                moved_u.push(u);
            }
        }
        for mut u in moved_u {
            u.file = new.to_string();
            let key = format!("{}\u{1f}{}\u{1f}{}", u.file, u.spec, u.line);
            self.unresolved.insert(key, u);
        }
        if let Some(ti) = self.test_imports.remove(old) {
            self.test_imports.insert(new.to_string(), ti);
        }
        if let Some(reason) = self.skipped.remove(old) {
            self.skipped.insert(new.to_string(), reason);
        }
        // Feature membership for the new path.
        self.sync_feature_for(new);
    }

    /// Drop file/symbol nodes whose rel_path is not in `keep` (full scans).
    /// Non-file kinds (features, declared nodes) are always kept.
    pub fn retain_files(&mut self, keep: &HashSet<String>) {
        let stale: Vec<String> = self
            .file_members
            .keys()
            .filter(|rel| !keep.contains(*rel))
            .cloned()
            .collect();
        if stale.is_empty() {
            return;
        }
        self.touch();
        for rel in stale {
            self.remove_file(&rel);
        }
    }

    // ---- features (heuristic semantic layer) ----

    /// Feature slug for a file: first meaningful path segment. `src/billing/x.ts`
    /// → `billing`; `src/x.ts` → `src`. Root-level files → `root`.
    pub fn feature_for_path(rel: &str) -> String {
        let mut segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() <= 1 {
            return "root".to_string();
        }
        // Skip generic container dirs when a more specific one follows.
        if matches!(segs[0], "src" | "lib" | "app" | "packages" | "crates") && segs.len() > 2 {
            segs.remove(0);
        }
        slug(segs[0])
    }

    fn sync_feature_for(&mut self, rel: &str) {
        let feat = Self::feature_for_path(rel);
        let fid = feature_node_id(&feat);
        self.upsert_node(SigNode {
            id: fid.clone(),
            kind: NodeKind::Feature,
            name: feat.clone(),
            rel_path: None,
            symbol_kind: None,
            qualified_name: None,
            line: None,
            end_line: None,
            exported: false,
            is_test: false,
            confidence: Confidence::Inferred,
            provenance: "heuristic".into(),
            first_seen_gen: 0,
            last_seen_gen: 0,
            meta: serde_json::json!({ "derivedFrom": "path" }),
        });
        let file_id = file_node_id(rel);
        if self.nodes.contains_key(&file_id) {
            self.add_edge(
                &fid,
                &file_id,
                EdgeKind::Contains,
                EdgeLayer::Semantic,
                Confidence::Inferred,
                "heuristic",
                vec![Evidence::new("heuristic", format!("feature '{feat}' from path '{rel}'"))],
                None,
            );
            // Link the workspace to its features.
            self.add_edge("ws:root", &fid, EdgeKind::Contains, EdgeLayer::Semantic, Confidence::Inferred, "heuristic", vec![], None);
        }
    }

    /// Recompute derived semantic edges: directional feature→feature `Related`
    /// aggregates of file imports (dependent → dependency), and `Tests` edges
    /// from test-scope imports collected during dependency sync. Call once per
    /// indexing batch (not per file).
    pub fn rebuild_derived_edges(&mut self) {
        self.touch();
        // --- feature Related edges (directional: depender → dependee) ---
        self.clear_layer_kinds(EdgeLayer::Semantic, &[EdgeKind::Related]);
        let file_feature: HashMap<String, String> = self
            .nodes
            .values()
            .filter(|n| n.kind == NodeKind::File)
            .filter_map(|n| n.rel_path.as_ref().map(|r| (file_node_id(r), feature_node_id(&Self::feature_for_path(r)))))
            .collect();
        // (dependent_feature, dependency_feature) -> (count, example spec)
        let mut pairs: HashMap<(String, String), (u32, String)> = HashMap::new();
        let import_edges: Vec<(String, String, Option<String>)> = self
            .edges
            .values()
            .filter(|e| e.kind == EdgeKind::Imports && e.layer == EdgeLayer::Structural)
            .map(|e| (e.from.clone(), e.to.clone(), e.via.clone()))
            .collect();
        for (from, to, via) in import_edges {
            let (Some(f1), Some(f2)) = (file_feature.get(&from), file_feature.get(&to)) else { continue };
            if f1 == f2 {
                continue;
            }
            let entry = pairs.entry((f1.clone(), f2.clone())).or_insert((0, via.unwrap_or_default()));
            entry.0 += 1;
        }
        let mut sorted: Vec<_> = pairs.into_iter().collect();
        sorted.sort_by_key(|(_, (c, _))| std::cmp::Reverse(*c));
        for ((f1, f2), (_count, via)) in sorted.into_iter().take(2_000) {
            // Direction follows the import: feature of the importing file
            // depends on the feature of the imported file.
            self.add_edge(
                &f1,
                &f2,
                EdgeKind::Related,
                EdgeLayer::Semantic,
                Confidence::Inferred,
                "heuristic",
                vec![Evidence::new("heuristic", format!("aggregated file imports ({via})"))],
                Some(via),
            );
        }

        // --- Tests edges: test-scope imports (in-file #[cfg(test)] modules,
        // #[test] fns, and whole test files) → the files they import ---
        self.clear_layer_kinds(EdgeLayer::Semantic, &[EdgeKind::Tests]);
        let test_imports = self.test_imports.clone();
        for (rel, targets) in test_imports {
            let fid = file_node_id(&rel);
            if !self.nodes.contains_key(&fid) {
                continue;
            }
            for (line, target) in targets {
                let tid = file_node_id(&target);
                if self.nodes.contains_key(&tid) {
                    self.add_edge(
                        &fid,
                        &tid,
                        EdgeKind::Tests,
                        EdgeLayer::Semantic,
                        Confidence::Inferred,
                        "tree-sitter",
                        vec![Evidence::new("tree-sitter", format!("{rel}:{line} test-scope import"))],
                        None,
                    );
                }
            }
        }
    }

    /// Replace the whole Usage layer with freshly resolved symbol edges.
    pub fn set_usage_edges(&mut self, edges: Vec<UsageEdgeInput>) {
        self.clear_layer(EdgeLayer::Usage);
        self.touch();
        let mut added = 0usize;
        for e in edges {
            // Ensure endpoints exist; skip silently otherwise (honest: no
            // dangling edges are ever created).
            if !self.nodes.contains_key(&e.from) || !self.nodes.contains_key(&e.to) {
                continue;
            }
            let confidence = if e.estimated { Confidence::Inferred } else { Confidence::Verified };
            let detail = format!("{} via {}", e.via, e.kind.as_str());
            if self.add_edge(
                &e.from,
                &e.to,
                e.kind,
                EdgeLayer::Usage,
                confidence,
                "tree-sitter",
                vec![Evidence::new("tree-sitter", format!("line {}: {detail}", e.line))],
                Some(e.via),
            ) {
                added += 1;
            }
        }
        let _ = added;
    }

    // ---- declared nodes/edges (agent & manual) ----

    /// Declare a non-code node (endpoint, data store, service, event, custom).
    /// Ids are derived from kind+name unless `id` is given.
    pub fn declare_node(
        &mut self,
        kind: NodeKind,
        name: &str,
        id: Option<String>,
        rel_path: Option<String>,
        meta: serde_json::Value,
        confidence: Confidence,
        provenance: &str,
    ) -> String {
        let nid = id.unwrap_or_else(|| match kind {
            NodeKind::Endpoint => endpoint_node_id("", name),
            NodeKind::DataStore => datastore_node_id(name),
            NodeKind::Service => service_node_id(name),
            NodeKind::Event => event_node_id(name),
            _ => format!("custom:{}", slug(name)),
        });
        if self.declared_nodes >= MAX_DECLARED_NODES && !self.nodes.contains_key(&nid) {
            return nid; // cap reached; report the intended id without storing
        }
        self.touch();
        self.upsert_node(SigNode {
            id: nid.clone(),
            kind,
            name: name.to_string(),
            rel_path,
            symbol_kind: None,
            qualified_name: None,
            line: None,
            end_line: None,
            exported: false,
            is_test: false,
            // Declared nodes can never be Verified unless a backend asserts them.
            confidence: if confidence == Confidence::Verified { Confidence::Inferred } else { confidence },
            provenance: provenance.to_string(),
            first_seen_gen: 0,
            last_seen_gen: 0,
            meta,
        });
        nid
    }

    /// Propose an edge between any two nodes. Agent/manual proposals are capped
    /// at `Inferred` unless provenance is a verifying backend (`lsp`, `runtime`).
    pub fn propose_edge(
        &mut self,
        from: &str,
        to: &str,
        kind: EdgeKind,
        confidence: Confidence,
        provenance: &str,
        detail: Option<String>,
    ) -> bool {
        let capped = match provenance {
            "lsp" | "runtime" | "tree-sitter" | "git" => confidence,
            _ => confidence.min(Confidence::Inferred),
        };
        let layer = match provenance {
            "runtime" => EdgeLayer::Runtime,
            "lsp" | "git" => EdgeLayer::Semantic,
            _ => EdgeLayer::Manual,
        };
        if self.declared_edges >= MAX_DECLARED_EDGES
            && !self.edges.contains_key(&EdgeKey::new(from, to, kind))
            && matches!(layer, EdgeLayer::Manual)
        {
            return false;
        }
        self.touch();
        self.add_edge(
            from,
            to,
            kind,
            layer,
            capped,
            provenance,
            vec![Evidence::new(provenance, detail.unwrap_or_default())],
            None,
        )
    }

    // ---- runtime ingestion ----

    /// Ingest runtime observations. Creates/updates Service/Event nodes and
    /// `RuntimeCalls`/`Triggers`/`ObservedWith` edges with `Observed` confidence.
    /// Returns the number of events accepted.
    pub fn ingest_runtime(&mut self, events: &[RuntimeEvent]) -> usize {
        if events.is_empty() {
            return 0;
        }
        self.touch();
        let mut accepted = 0usize;
        for ev in events {
            let at = ev.at_ms.unwrap_or_else(wonder_core::now_ms);
            let sid = service_node_id(&ev.service);
            self.upsert_node(SigNode {
                id: sid.clone(),
                kind: NodeKind::Service,
                name: ev.service.clone(),
                rel_path: None,
                symbol_kind: None,
                qualified_name: None,
                line: None,
                end_line: None,
                exported: false,
                is_test: false,
                confidence: Confidence::Observed,
                provenance: "runtime".into(),
                first_seen_gen: 0,
                last_seen_gen: 0,
                meta: serde_json::json!({ "operations": ev.operation }),
            });
            let detail_kind = ev.kind.clone().unwrap_or_else(|| "call".into());
            let mut targets: Vec<(String, EdgeKind)> = Vec::new();
            if let Some(ts) = &ev.target_service {
                targets.push((service_node_id(ts), EdgeKind::RuntimeCalls));
            }
            if let Some(tp) = &ev.target_path {
                let fid = file_node_id(tp);
                if self.nodes.contains_key(&fid) {
                    targets.push((fid, EdgeKind::RuntimeCalls));
                }
            }
            if let Some(en) = &ev.event {
                let eid = event_node_id(en);
                self.upsert_node(SigNode {
                    id: eid.clone(),
                    kind: NodeKind::Event,
                    name: en.clone(),
                    rel_path: None,
                    symbol_kind: None,
                    qualified_name: None,
                    line: None,
                    end_line: None,
                    exported: false,
                    is_test: false,
                    confidence: Confidence::Observed,
                    provenance: "runtime".into(),
                    first_seen_gen: 0,
                    last_seen_gen: 0,
                    meta: serde_json::Value::Null,
                });
                targets.push((eid, EdgeKind::Triggers));
            }
            if targets.is_empty() {
                // Self-observation: service "performed" operation — record as
                // ObservedWith self-loop allowed for runtime telemetry.
                let key = EdgeKey::new(&sid, &sid, EdgeKind::ObservedWith);
                if !self.edges.contains_key(&key) && self.edges.len() < MAX_RUNTIME_EDGES {
                    self.insert_edge_indexed(
                        key,
                        SigEdge {
                            from: sid.clone(),
                            to: sid.clone(),
                            kind: EdgeKind::ObservedWith,
                            layer: EdgeLayer::Runtime,
                            confidence: Confidence::Observed,
                            score: Confidence::Observed.score(),
                            provenance: "runtime".into(),
                            evidence: vec![Evidence::new("runtime", format!("{} {}", detail_kind, ev.operation))],
                            via: Some(ev.operation.clone()),
                            observed_count: 1,
                            first_ms: Some(at),
                            last_ms: Some(at),
                            first_seen_gen: self.generation,
                            last_seen_gen: self.generation,
                        },
                    );
                } else if let Some(e) = self.edges.get_mut(&EdgeKey::new(&sid, &sid, EdgeKind::ObservedWith)) {
                    e.observed_count += 1;
                    e.last_ms = Some(at);
                    e.last_seen_gen = self.generation;
                }
                accepted += 1;
                continue;
            }
            for (tid, ekind) in targets {
                // Ensure target service node exists for service targets.
                if ekind == EdgeKind::RuntimeCalls && tid.starts_with("service:") && !self.nodes.contains_key(&tid) {
                    // target service name unknown here; create minimal node.
                    // (target_service was slugged; recover display name is not
                    // possible — store slug.)
                    let name = tid.trim_start_matches("service:").to_string();
                    self.upsert_node(SigNode {
                        id: tid.clone(),
                        kind: NodeKind::Service,
                        name,
                        rel_path: None,
                        symbol_kind: None,
                        qualified_name: None,
                        line: None,
                        end_line: None,
                        exported: false,
                        is_test: false,
                        confidence: Confidence::Observed,
                        provenance: "runtime".into(),
                        first_seen_gen: 0,
                        last_seen_gen: 0,
                        meta: serde_json::Value::Null,
                    });
                }
                let key = EdgeKey::new(&sid, &tid, ekind);
                if let Some(e) = self.edges.get_mut(&key) {
                    e.observed_count += 1;
                    e.last_ms = Some(at);
                    e.last_seen_gen = self.generation;
                    if e.evidence.len() < MAX_EVIDENCE_PER_EDGE {
                        e.evidence.push(Evidence::new("runtime", format!("{}", ev.operation)));
                    }
                } else {
                    if self.edges.len() >= MAX_RUNTIME_EDGES + MAX_EDGES {
                        continue;
                    }
                    self.insert_edge_indexed(
                        key,
                        SigEdge {
                            from: sid.clone(),
                            to: tid,
                            kind: ekind,
                            layer: EdgeLayer::Runtime,
                            confidence: Confidence::Observed,
                            score: Confidence::Observed.score(),
                            provenance: "runtime".into(),
                            evidence: vec![Evidence::new("runtime", format!("{} {}", detail_kind, ev.operation))],
                            via: Some(ev.operation.clone()),
                            observed_count: 1,
                            first_ms: Some(at),
                            last_ms: Some(at),
                            first_seen_gen: self.generation,
                            last_seen_gen: self.generation,
                        },
                    );
                }
            }
            accepted += 1;
        }
        // Evict oldest runtime edges beyond the cap.
        if self.edges.len() > MAX_EDGES {
            let mut runtime: Vec<(u64, EdgeKey)> = self
                .edges
                .iter()
                .filter(|(_, e)| e.layer == EdgeLayer::Runtime)
                .map(|(k, e)| (e.last_ms.unwrap_or(0), EdgeKey::new(&k.from, &k.to, k.kind)))
                .collect();
            runtime.sort_by_key(|(ms, _)| *ms);
            let excess = self.edges.len() - MAX_EDGES;
            for (_, k) in runtime.into_iter().take(excess.min(MAX_RUNTIME_EDGES)) {
                self.remove_edge_key(&k);
            }
        }
        accepted
    }

    // ---- queries ----

    /// Resolve an agent-supplied reference to node ids: `path`, `path::name`,
    /// `path#name`, `feature:x`, `service:x`, or a raw node id.
    pub fn resolve_ref(&self, r: &str) -> Vec<String> {
        let r = r.trim();
        if r.is_empty() {
            return vec![];
        }
        if self.nodes.contains_key(r) {
            return vec![r.to_string()];
        }
        // path::symbol or path#symbol
        for sep in ["::", "#"] {
            if let Some((path, sym)) = r.split_once(sep) {
                let fid = file_node_id(path);
                let mut out = vec![];
                if let Some(members) = self.file_members.get(path) {
                    for id in members {
                        if let Some(n) = self.nodes.get(id) {
                            if n.kind == NodeKind::Symbol
                                && (n.name == sym
                                    || n.qualified_name.as_deref() == Some(sym)
                                    || id.ends_with(&format!(":{sym}")))
                            {
                                out.push(id.clone());
                            }
                        }
                    }
                }
                if out.is_empty() && self.nodes.contains_key(&fid) {
                    out.push(fid);
                }
                if !out.is_empty() {
                    return out;
                }
                // `path` wasn't a file — fall through to fuzzy matching so
                // refs like `Type::method` can still resolve by qualified name.
            }
        }
        // feature:/service:/event:/endpoint:/datastore:/custom: prefixes
        for prefix in ["feature:", "service:", "event:", "endpoint:", "datastore:", "custom:"] {
            if let Some(rest) = r.strip_prefix(prefix) {
                let id = format!("{prefix}{}", slug(rest));
                if self.nodes.contains_key(&id) {
                    return vec![id];
                }
            }
        }
        // Bare file path.
        let fid = file_node_id(r);
        if self.nodes.contains_key(&fid) {
            return vec![fid];
        }
        // Fuzzy: symbol name / qualified-name / id scan.
        let lower = r.to_lowercase();
        let mut hits: Vec<String> = self
            .nodes
            .values()
            .filter(|n| {
                n.name.to_lowercase() == lower
                    || n.id.to_lowercase() == lower
                    || n.qualified_name.as_deref().map(|q| q.to_lowercase() == lower).unwrap_or(false)
            })
            .map(|n| n.id.clone())
            .collect();
        hits.sort();
        hits.truncate(8);
        hits
    }

    /// Search nodes by substring over id/name/rel_path.
    pub fn find_nodes(&self, query: &str, kind: Option<NodeKind>, limit: usize) -> Vec<&SigNode> {
        let q = query.trim().to_lowercase();
        let mut hits: Vec<&SigNode> = self
            .nodes
            .values()
            .filter(|n| kind.map(|k| n.kind == k).unwrap_or(true))
            .filter(|n| {
                q.is_empty()
                    || n.name.to_lowercase().contains(&q)
                    || n.qualified_name.as_deref().map(|qn| qn.to_lowercase().contains(&q)).unwrap_or(false)
                    || n.id.to_lowercase().contains(&q)
                    || n.rel_path.as_deref().map(|p| p.to_lowercase().contains(&q)).unwrap_or(false)
            })
            .collect();
        hits.sort_by(|a, b| {
            let an = a.name.to_lowercase().starts_with(&q);
            let bn = b.name.to_lowercase().starts_with(&q);
            bn.cmp(&an).then_with(|| a.id.cmp(&b.id))
        });
        hits.truncate(limit);
        hits
    }

    /// Outgoing edges of a node (optionally filtered).
    pub fn out_edges(&self, id: &str) -> Vec<&SigEdge> {
        self.out_adj
            .get(id)
            .map(|ks| ks.iter().filter_map(|k| self.edges.get(k)).collect())
            .unwrap_or_default()
    }
    pub fn in_edges(&self, id: &str) -> Vec<&SigEdge> {
        self.in_adj
            .get(id)
            .map(|ks| ks.iter().filter_map(|k| self.edges.get(k)).collect())
            .unwrap_or_default()
    }

    /// All edges touching a node (both directions), for evidence reports.
    pub fn evidence_for(&self, id: &str) -> Vec<&SigEdge> {
        let mut out = self.out_edges(id);
        out.extend(self.in_edges(id));
        out.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.from.cmp(&b.from)));
        out
    }

    fn edge_allowed(&self, e: &SigEdge, opts: &TraverseOptions) -> bool {
        if !e.kind.is_dependency() {
            return false;
        }
        if !opts.edge_kinds.is_empty() && !opts.edge_kinds.contains(&e.kind) {
            return false;
        }
        if e.score < opts.min_score {
            return false;
        }
        if !opts.include_low_confidence && matches!(e.confidence, Confidence::Inferred | Confidence::Historical | Confidence::Unknown) {
            return false;
        }
        if let Some(max_age) = opts.max_runtime_age_ms {
            if e.layer == EdgeLayer::Runtime {
                let age = wonder_core::now_ms().saturating_sub(e.last_ms.unwrap_or(0));
                if age > max_age {
                    return false;
                }
            }
        }
        true
    }

    /// Neighbour ids of `id` given direction. Dependents = incoming edges,
    /// Dependencies = outgoing edges.
    fn neighbours(&self, id: &str, direction: Direction, opts: &TraverseOptions) -> Vec<(String, &SigEdge)> {
        let mut out: Vec<(String, &SigEdge)> = Vec::new();
        let inbound = matches!(direction, Direction::Dependents | Direction::Both);
        let outbound = matches!(direction, Direction::Dependencies | Direction::Both);
        if inbound {
            for e in self.in_edges(id) {
                if self.edge_allowed(e, opts) && e.from != id {
                    out.push((e.from.clone(), e));
                }
            }
        }
        if outbound {
            for e in self.out_edges(id) {
                if self.edge_allowed(e, opts) && e.to != id {
                    out.push((e.to.clone(), e));
                }
            }
        }
        out
    }

    /// Expand Feature seeds to their member file nodes. Feature→file membership
    /// uses `Contains` (hierarchy, not dependency), so traversal cannot cross
    /// it — but a feature query semantically means "everything in this
    /// feature", so member files become additional seeds. Feature→feature
    /// `Related` edges remain traversable in both directions.
    fn expand_seeds(&self, seeds: &[String]) -> Vec<String> {
        let mut out = seeds.to_vec();
        for s in seeds {
            let is_feature = self
                .nodes
                .get(s)
                .map(|n| n.kind == NodeKind::Feature)
                .unwrap_or(false);
            if !is_feature {
                continue;
            }
            for e in self.out_edges(s) {
                if e.kind == EdgeKind::Contains && e.layer == EdgeLayer::Semantic {
                    out.push(e.to.clone());
                }
            }
        }
        out
    }

    /// Bounded best-score traversal from seeds. Returns ranked items with the
    /// best path found per node (Dijkstra-style max-product over edge weights).
    pub fn traverse(&self, seeds: &[String], opts: &TraverseOptions) -> TraversalResult {
        let expanded = self.expand_seeds(seeds);
        let seeds = expanded.as_slice();
        let max_depth = opts.max_depth.clamp(1, MAX_TRAVERSAL_DEPTH);
        let max_items = opts.max_items.clamp(1, MAX_IMPACT_ITEMS);
        // Simple bounded BFS with best-score relaxation — deterministic and
        // easy to audit. Each node keeps the best (score, depth, path,
        // min-confidence) found; confidence propagates weakest-link.
        let mut best: HashMap<String, (f32, u32, Vec<String>, Vec<EdgeKind>, Confidence)> = HashMap::new();
        let mut frontier: VecDeque<(String, f32, u32, Vec<String>, Vec<EdgeKind>, Confidence)> = VecDeque::new();
        for s in seeds {
            frontier.push_back((s.clone(), 1.0, 0, vec![s.clone()], vec![], Confidence::Verified));
        }
        let mut expansions = 0usize;
        let mut max_depth_reached = 0u32;
        let mut truncated = false;

        while let Some((id, score, depth, path, kinds, min_conf)) = frontier.pop_front() {
            if expansions >= MAX_TRAVERSAL_NODES {
                truncated = true;
                break;
            }
            if depth >= max_depth {
                continue;
            }
            expansions += 1;
            max_depth_reached = max_depth_reached.max(depth + 1);
            for (nid, e) in self.neighbours(&id, opts.direction, opts) {
                if path.contains(&nid) {
                    continue; // avoid cycles along the current path
                }
                let hop = e.kind.impact_weight() * e.score * 0.9f32.powi(depth as i32);
                let nscore = score * hop;
                let nmin = std::cmp::min(min_conf, e.confidence);
                let mut npath = path.clone();
                npath.push(nid.clone());
                let mut nkinds = kinds.clone();
                nkinds.push(e.kind);
                let entry = best.entry(nid.clone()).or_insert((0.0, 0, vec![], vec![], Confidence::Verified));
                if nscore > entry.0 || (nscore == entry.0 && depth + 1 < entry.1) {
                    *entry = (nscore, depth + 1, npath.clone(), nkinds.clone(), nmin);
                    if depth + 1 < max_depth {
                        frontier.push_back((nid.clone(), nscore, depth + 1, npath, nkinds, nmin));
                    }
                }
            }
        }
        // Materialise items sorted by score desc.
        let mut items: Vec<TraversalItem> = Vec::new();
        for (nid, (score, depth, path, kinds, min_conf)) in best {
            if items.len() >= max_items {
                truncated = true;
                break;
            }
            if let Some(n) = self.nodes.get(&nid) {
                items.push(TraversalItem {
                    node_id: nid,
                    kind: n.kind,
                    name: n.name.clone(),
                    rel_path: n.rel_path.clone(),
                    depth,
                    score,
                    min_confidence: min_conf,
                    path,
                    edge_kinds: kinds,
                });
            }
        }
        items.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then(a.node_id.cmp(&b.node_id)));
        let total = items.len();
        TraversalResult {
            direction: match opts.direction {
                Direction::Dependents => "dependents",
                Direction::Dependencies => "dependencies",
                Direction::Both => "both",
            }
            .to_string(),
            seeds: seeds.to_vec(),
            items,
            total,
            truncated,
            expansions,
            max_depth_reached,
            revision: self.generation,
            limitations: {
                let mut l = vec![
                    "Traversal covers graph-known relationships only; dynamic dispatch, reflection and external services are invisible unless runtime-observed.".to_string(),
                    "Depth and score caps mean this is a bounded approximation, not a proof of completeness.".to_string(),
                ];
                l.extend(self.coverage_notes());
                l
            },
        }
    }

    /// Change-impact analysis over all edge layers.
    pub fn impact(&self, seeds: &[String], opts: &TraverseOptions) -> ImpactReport {
        let mut trav = self.traverse(seeds, opts);
        // Symbol seeds traverse symbol-level call/reference edges only. Calls
        // through local receivers, dynamic dispatch and unresolved same-name
        // overloads produce no edges, so a sparse or empty result must not be
        // read as proof that nothing depends on the symbol.
        let symbol_seeded = seeds.iter().any(|s| {
            self.nodes
                .get(s)
                .map(|n| n.kind == NodeKind::Symbol)
                .unwrap_or(false)
        });
        if symbol_seeded {
            trav.limitations.push(
                "Symbol seeds traverse resolved call/reference edges only; method calls on local receivers, dynamic dispatch and ambiguous same-name definitions may be missed — sparse results are not proof of no dependents.".into(),
            );
        }
        // Feature seeds expand to member files inside traverse(); those files
        // are themselves affected even though seeds never appear as items.
        // Only files ADDED by feature expansion count as member files — plain
        // file seeds must not mark themselves affected.
        let mut member_files: HashSet<String> = HashSet::new();
        for s in self.expand_seeds(seeds).into_iter().skip(seeds.len()) {
            if let Some(n) = self.nodes.get(&s) {
                if n.kind == NodeKind::File {
                    if let Some(rp) = &n.rel_path {
                        member_files.insert(rp.clone());
                    }
                }
            }
        }
        let mut items: Vec<ImpactItem> = Vec::new();
        let mut affected_files: HashSet<String> = member_files;
        let mut affected_symbols: HashSet<String> = HashSet::new();
        let mut related_tests: Vec<ImpactItem> = Vec::new();
        let mut untested: HashSet<String> = HashSet::new();
        let mut min_conf = Confidence::Verified;

        for t in &trav.items {
            let Some(n) = self.nodes.get(&t.node_id) else { continue };
            // Weakest-link confidence propagated along the best path.
            if t.min_confidence < min_conf {
                min_conf = t.min_confidence;
            }
            if let Some(rp) = &n.rel_path {
                affected_files.insert(rp.clone());
                if n.kind == NodeKind::Symbol {
                    affected_symbols.insert(format!("{rp}::{}", n.name));
                }
            }
            let item = ImpactItem {
                node_id: t.node_id.clone(),
                kind: n.kind,
                name: n.name.clone(),
                rel_path: n.rel_path.clone(),
                symbol_kind: n.symbol_kind.clone(),
                is_test: n.is_test,
                depth: t.depth,
                score: t.score,
                min_confidence: t.min_confidence,
                path: t.path.clone(),
                edge_kinds: t.edge_kinds.clone(),
            };
            if n.is_test || t.edge_kinds.contains(&EdgeKind::Tests) {
                related_tests.push(item.clone());
            }
            items.push(item);
        }

        // Tests that reach the seeds through Tests edges (reverse).
        let mut test_opts = opts.clone();
        test_opts.direction = Direction::Dependents;
        test_opts.edge_kinds = vec![EdgeKind::Tests];
        test_opts.max_depth = opts.max_depth.min(6);
        test_opts.max_items = 200;
        let test_trav = self.traverse(seeds, &test_opts);
        for t in test_trav.items {
            if let Some(n) = self.nodes.get(&t.node_id) {
                if (n.is_test || n.kind == NodeKind::File) && !related_tests.iter().any(|x| x.node_id == t.node_id) {
                    related_tests.push(ImpactItem {
                        node_id: t.node_id.clone(),
                        kind: n.kind,
                        name: n.name.clone(),
                        rel_path: n.rel_path.clone(),
                        symbol_kind: n.symbol_kind.clone(),
                        is_test: n.is_test,
                        depth: t.depth,
                        score: t.score,
                        min_confidence: t.min_confidence,
                        path: t.path.clone(),
                        edge_kinds: t.edge_kinds.clone(),
                    });
                }
            }
        }

        // Untested affected files: affected source files that are not tests and
        // have no related test covering them (test file's Tests edge targets
        // them, or the test file itself is affected).
        let tested: HashSet<String> = {
            let mut s = HashSet::new();
            for e in self.edges.values().filter(|e| e.kind == EdgeKind::Tests) {
                if let Some(tn) = self.nodes.get(&e.to) {
                    if let Some(rp) = &tn.rel_path {
                        s.insert(rp.clone());
                    }
                }
            }
            s
        };
        for f in &affected_files {
            if !tested.contains(f) {
                untested.insert(f.clone());
            }
        }

        // Risk score.
        let mut factors: Vec<String> = Vec::new();
        let file_count = affected_files.len() as f32;
        let sym_count = affected_symbols.len() as f32;
        let mut risk = (file_count * 0.06 + sym_count * 0.02).min(0.6);
        if related_tests.is_empty() && !affected_files.is_empty() {
            risk += 0.2;
            factors.push("no related tests detected".into());
        }
        if trav.truncated {
            risk += 0.15;
            factors.push("traversal truncated — impact may be incomplete".into());
        }
        let inferred_frac = {
            let total = trav.items.len().max(1) as f32;
            trav.items.iter().filter(|i| matches!(i.edge_kinds.first(), Some(EdgeKind::Related))).count() as f32 / total
        };
        let _ = inferred_frac;
        if min_conf <= Confidence::Inferred {
            risk += 0.1;
            factors.push("some relationships are inferred, not verified".into());
        }
        let _ = inferred_frac;
        risk = risk.clamp(0.0, 1.0);
        let level = if risk < 0.34 { "low" } else if risk < 0.67 { "medium" } else { "high" }.to_string();

        let total = items.len();
        let mut affected_files_v: Vec<String> = affected_files.into_iter().collect();
        affected_files_v.sort();
        let mut affected_symbols_v: Vec<String> = affected_symbols.into_iter().collect();
        affected_symbols_v.sort();
        related_tests.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        let mut untested_v: Vec<String> = untested.into_iter().collect();
        untested_v.sort();

        ImpactReport {
            seeds: seeds.to_vec(),
            direction: trav.direction.clone(),
            items,
            affected_files: affected_files_v,
            affected_symbols: affected_symbols_v,
            related_tests,
            untested_files: untested_v,
            risk: RiskAssessment { score: risk, level, factors },
            total,
            truncated: trav.truncated,
            revision: self.generation,
            fs_generation: self.fs_generation,
            limitations: trav.limitations,
        }
    }

    /// Ego-network context around a node: nodes+edges within `hops`.
    pub fn context(&self, id: &str, hops: u32) -> Option<ContextResult> {
        if !self.nodes.contains_key(id) {
            return None;
        }
        let hops = hops.clamp(1, MAX_TRAVERSAL_DEPTH);
        let mut node_set: HashSet<String> = HashSet::from([id.to_string()]);
        let mut frontier: VecDeque<(String, u32)> = VecDeque::from([(id.to_string(), 0)]);
        let mut truncated = false;
        while let Some((nid, d)) = frontier.pop_front() {
            if d >= hops {
                continue;
            }
            if node_set.len() >= MAX_TRAVERSAL_NODES {
                truncated = true;
                break;
            }
            for e in self.evidence_for(&nid) {
                for other in [&e.from, &e.to] {
                    if !node_set.contains(other) {
                        node_set.insert(other.clone());
                        frontier.push_back((other.clone(), d + 1));
                    }
                }
            }
        }
        let nodes: Vec<SigNode> = node_set.iter().filter_map(|i| self.nodes.get(i).cloned()).collect();
        // Collect incident edges via adjacency (O(edges touching the set),
        // not O(all edges)).
        let mut edge_keys: HashSet<EdgeKey> = HashSet::new();
        for nid in &node_set {
            if let Some(ks) = self.out_adj.get(nid) {
                for k in ks {
                    if node_set.contains(&k.to) {
                        edge_keys.insert(k.clone());
                    }
                }
            }
            if let Some(ks) = self.in_adj.get(nid) {
                for k in ks {
                    if node_set.contains(&k.from) {
                        edge_keys.insert(k.clone());
                    }
                }
            }
        }
        let mut edges: Vec<SigEdge> = edge_keys.iter().filter_map(|k| self.edges.get(k).cloned()).collect();
        edges.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.from.cmp(&b.from)));
        let mut limitations = vec!["Context is bounded by hop count and node caps.".to_string()];
        limitations.extend(self.coverage_notes());
        Some(ContextResult {
            center: id.to_string(),
            hops,
            nodes,
            edges,
            truncated,
            revision: self.generation,
            limitations,
        })
    }

    /// Shortest path (fewest hops) between two nodes over dependency edges.
    pub fn trace_path(&self, from: &str, to: &str, max_depth: u32) -> PathResult {
        let max_depth = max_depth.clamp(1, MAX_TRAVERSAL_DEPTH);
        if from == to {
            return PathResult {
                from: from.into(),
                to: to.into(),
                steps: vec![from.into()],
                found: true,
                depth: 0,
                revision: self.generation,
            };
        }
        // BFS over dependency edges, both layers, undirected-ish via Both.
        let opts = TraverseOptions { direction: Direction::Both, max_depth, max_items: 1, ..Default::default() };
        let mut prev: HashMap<String, (String, EdgeKind)> = HashMap::new(); // node -> (prev_node, edge_kind)
        let mut q: VecDeque<(String, u32)> = VecDeque::from([(from.to_string(), 0)]);
        let mut seen: HashSet<String> = HashSet::from([from.to_string()]);
        let mut found = false;
        while let Some((id, d)) = q.pop_front() {
            if d >= max_depth {
                continue;
            }
            for (nid, e) in self.neighbours(&id, Direction::Both, &opts) {
                if seen.insert(nid.clone()) {
                    prev.insert(nid.clone(), (id.clone(), e.kind));
                    if nid == to {
                        found = true;
                        break;
                    }
                    q.push_back((nid, d + 1));
                }
            }
            if found {
                break;
            }
        }
        if !found {
            return PathResult {
                from: from.into(),
                to: to.into(),
                steps: vec![],
                found: false,
                depth: 0,
                revision: self.generation,
            };
        }
        // Reconstruct.
        let mut steps = vec![to.to_string()];
        let mut cur = to.to_string();
        let mut depth = 0u32;
        while cur != from {
            if let Some((p, k)) = prev.get(&cur) {
                steps.push(format!("--{}-->", k.as_str()));
                steps.push(p.clone());
                cur = p.clone();
                depth += 1;
            } else {
                break;
            }
        }
        steps.push(from.to_string());
        steps.reverse();
        PathResult { from: from.into(), to: to.into(), steps, found: true, depth, revision: self.generation }
    }

    /// Nodes changed since `gen` (last_seen_gen > gen), capped.
    pub fn changes_since(&self, gen: u64, cap: usize) -> Vec<String> {
        let mut v: Vec<String> = self
            .nodes
            .values()
            .filter(|n| n.last_seen_gen > gen)
            .map(|n| n.id.clone())
            .collect();
        v.sort();
        v.truncate(cap);
        v
    }

    /// Machine-readable-ish coverage disclosure: what the graph can and
    /// cannot see right now. Surfaced in query `limitations` so agents never
    /// mistake missing coverage for confirmed absence.
    pub fn coverage_notes(&self) -> Vec<String> {
        let mut notes = vec![
            "Symbol extraction: tree-sitter for Rust/TypeScript/JavaScript (incl. methods, nested items, qualified paths); other languages contribute file-level nodes only — an empty symbol result is NOT proof of absence.".to_string(),
            "Feature nodes are directory-derived heuristics (provenance 'heuristic'), not verified business capabilities.".to_string(),
        ];
        if !self.skipped.is_empty() {
            notes.push(format!("{} file(s) seen but not analysed (skipped): {:?}", self.skipped.len(), self.skipped.iter().take(5).collect::<Vec<_>>()));
        }
        let truncated_files = self
            .nodes
            .values()
            .filter(|n| n.kind == NodeKind::File && n.meta.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false))
            .count();
        if truncated_files > 0 {
            notes.push(format!("{truncated_files} file(s) exceeded extraction caps — their symbol/import lists are incomplete."));
        }
        if !self.unresolved.is_empty() {
            notes.push(format!("{} local import specifier(s) unresolved — dependencies through them are invisible.", self.unresolved.len()));
        }
        let runtime_edges = self.edges.values().filter(|e| e.layer == EdgeLayer::Runtime).count();
        if runtime_edges == 0 {
            notes.push("No runtime observations recorded — runtime relationships are unknown, not absent.".to_string());
        }
        notes
    }

    /// Runtime edges with no corresponding static (non-runtime) edge between
    /// the same endpoints — evidence of relationships static analysis missed
    /// (dynamic dispatch, reflection, external wiring). Observed ≠ verified.
    pub fn runtime_divergence(&self) -> Vec<SigEdge> {
        let static_pairs: HashSet<(&str, &str)> = self
            .edges
            .values()
            .filter(|s| s.layer != EdgeLayer::Runtime)
            .map(|s| (s.from.as_str(), s.to.as_str()))
            .collect();
        let mut out: Vec<SigEdge> = self
            .edges
            .values()
            .filter(|e| e.layer == EdgeLayer::Runtime && !static_pairs.contains(&(e.from.as_str(), e.to.as_str())))
            .cloned()
            .collect();
        out.sort_by(|a, b| b.observed_count.cmp(&a.observed_count).then(a.from.cmp(&b.from)));
        out.truncate(500);
        out
    }

    pub fn stats(&self) -> SigStats {
        let mut files = 0;
        let mut symbols = 0;
        let mut features = 0;
        let mut services = 0;
        let mut events = 0;
        let mut endpoints = 0;
        let mut data_stores = 0;
        let mut tests = 0;
        let mut truncated_files = 0usize;
        for n in self.nodes.values() {
            match n.kind {
                NodeKind::File => {
                    files += 1;
                    if n.meta.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false) {
                        truncated_files += 1;
                    }
                }
                NodeKind::Symbol => symbols += 1,
                NodeKind::Feature => features += 1,
                NodeKind::Service => services += 1,
                NodeKind::Event => events += 1,
                NodeKind::Endpoint => endpoints += 1,
                NodeKind::DataStore => data_stores += 1,
                _ => {}
            }
            if n.is_test {
                tests += 1;
            }
        }
        let runtime_edges = self.edges.values().filter(|e| e.layer == EdgeLayer::Runtime).count();
        SigStats {
            nodes: self.nodes.len(),
            edges: self.edges.len(),
            files,
            symbols,
            features,
            services,
            events,
            endpoints,
            data_stores,
            tests,
            unresolved_imports: self.unresolved.len(),
            runtime_edges,
            generation: self.generation,
            fs_generation: self.fs_generation,
            truncated_edges: self.truncated_edges,
            skipped_files: self.skipped.len(),
            truncated_files,
            historical_edges: self.history.len(),
        }
    }

    /// Graph consistency + staleness report.
    pub fn verify(&self, current_fs_generation: u64) -> VerifyReport {
        let mut issues: Vec<VerifyIssue> = Vec::new();
        let mut dangling = 0usize;
        let mut dangling_subjects: Vec<String> = Vec::new();
        for e in self.edges.values() {
            let mut bad = false;
            if !self.nodes.contains_key(&e.from) {
                bad = true;
            }
            if !self.nodes.contains_key(&e.to) {
                bad = true;
            }
            if bad {
                dangling += 1;
                if dangling_subjects.len() < 20 {
                    dangling_subjects.push(format!("{}->{}", e.from, e.to));
                }
            }
        }
        if dangling > 0 {
            issues.push(VerifyIssue {
                level: "error".into(),
                code: "DANGLING_EDGES".into(),
                message: format!("{dangling} edges reference missing nodes"),
                subjects: dangling_subjects,
            });
        }
        // Orphan file nodes: files with no contains/imports edges at all.
        let mut orphan_files = 0usize;
        let mut orphan_subjects = Vec::new();
        for n in self.nodes.values() {
            if n.kind != NodeKind::File {
                continue;
            }
            let has_edges = self.out_adj.get(&n.id).map(|v| !v.is_empty()).unwrap_or(false)
                || self.in_adj.get(&n.id).map(|v| !v.is_empty()).unwrap_or(false);
            if !has_edges {
                orphan_files += 1;
                if orphan_subjects.len() < 20 {
                    orphan_subjects.push(n.id.clone());
                }
            }
        }
        if orphan_files > 0 {
            issues.push(VerifyIssue {
                level: "warn".into(),
                code: "ORPHAN_FILES".into(),
                message: format!("{orphan_files} files have no relationships (isolated or unanalysed)"),
                subjects: orphan_subjects,
            });
        }
        if !self.unresolved.is_empty() {
            issues.push(VerifyIssue {
                level: "info".into(),
                code: "UNRESOLVED_IMPORTS".into(),
                message: format!("{} local imports could not be resolved", self.unresolved.len()),
                subjects: vec![],
            });
        }
        if !self.skipped.is_empty() {
            let mut subjects: Vec<String> = self.skipped.keys().take(20).cloned().collect();
            subjects.sort();
            issues.push(VerifyIssue {
                level: "warn".into(),
                code: "SKIPPED_FILES".into(),
                message: format!("{} file(s) were seen but not analysed — coverage is incomplete", self.skipped.len()),
                subjects,
            });
        }
        let truncated_files: Vec<String> = self
            .nodes
            .values()
            .filter(|n| n.kind == NodeKind::File && n.meta.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false))
            .map(|n| n.id.clone())
            .take(20)
            .collect();
        if !truncated_files.is_empty() {
            issues.push(VerifyIssue {
                level: "info".into(),
                code: "TRUNCATED_FILES".into(),
                message: "Some files exceeded extraction caps; their symbol/import lists are partial".into(),
                subjects: truncated_files,
            });
        }
        let stale = self.fs_generation < current_fs_generation;
        if stale {
            issues.push(VerifyIssue {
                level: "warn".into(),
                code: "STALE_GRAPH".into(),
                message: format!(
                    "SIG synced at fs generation {} but filesystem graph is at {} — re-index before trusting results",
                    self.fs_generation, current_fs_generation
                ),
                subjects: vec![],
            });
        }
        if self.truncated_edges {
            issues.push(VerifyIssue {
                level: "warn".into(),
                code: "EDGE_CAP".into(),
                message: format!("edge cap ({MAX_EDGES}) reached; graph is truncated"),
                subjects: vec![],
            });
        }
        VerifyReport {
            schema: self.schema,
            generation: self.generation,
            fs_generation: self.fs_generation,
            current_fs_generation,
            stale,
            nodes: self.nodes.len(),
            edges: self.edges.len(),
            dangling_edges: dangling,
            duplicate_edges: 0,
            orphan_files,
            unresolved_imports: self.unresolved.len(),
            issues,
        }
    }

    // ---- persistence ----

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p)?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(self).map_err(std::io::Error::other)?)?;
        std::fs::rename(tmp, path)
    }

    /// Load a cached SIG. Returns None for missing/corrupt/newer-schema data —
    /// the caller rebuilds by re-syncing (the engine's full scan does this).
    pub fn load(path: &Path) -> Option<SigGraph> {
        let bytes = std::fs::read(path).ok()?;
        let g: SigGraph = serde_json::from_slice(&bytes).ok()?;
        if g.schema != SIG_SCHEMA || !g.nodes.contains_key("ws:root") {
            return None;
        }
        Some(g)
    }

    /// Full JSON export for agents/external tools.
    pub fn export_json(&self) -> serde_json::Value {
        serde_json::to_value(self).unwrap_or(serde_json::Value::Null)
    }
}

/// Cache file for a workspace root, beside the filesystem graph cache.
pub fn sig_cache_file_for(root: &Path) -> PathBuf {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    let key = wonder_core::fnv1a(root.to_string_lossy().as_bytes());
    base.join("wonder-dev").join(format!("sig-{key:016x}.json"))
}

/// Garbage-collect stale `sig-*.json` caches in `dir`: keeps `keep_name`
/// (the current workspace's cache) plus the `keep_newest` most recently
/// modified others, deletes the rest. Returns the number removed.
pub fn gc_sig_caches(dir: &Path, keep_name: &str, keep_newest: usize) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !(name.starts_with("sig-") && name.ends_with(".json")) || name == keep_name {
            continue;
        }
        let mtime = e.metadata().ok().and_then(|m| m.modified().ok()).unwrap_or(std::time::UNIX_EPOCH);
        candidates.push((mtime, e.path()));
    }
    candidates.sort_by_key(|(t, _)| std::cmp::Reverse(*t));
    let mut removed = 0usize;
    for (_, path) in candidates.into_iter().skip(keep_newest) {
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn facts_with_imports(imports: Vec<ImportInput>) -> FileFactsInput {
        FileFactsInput { imports, ..Default::default() }
    }

    fn imp(spec: &str, resolved: Option<&str>) -> ImportInput {
        ImportInput {
            spec: spec.into(),
            kind: "import",
            line: 1,
            resolved: resolved.map(|s| s.to_string()),
            names: vec![],
            // Approximate the engine's candidate check for tests: relative and
            // workspace-ish specs could resolve; bare packages cannot.
            unresolved_candidate: resolved.is_none()
                && (spec.starts_with('.') || spec.starts_with("crate::") || spec.starts_with('/')),
            test_scope: false,
        }
    }

    fn sym(name: &str) -> SymbolInput {
        SymbolInput {
            name: name.into(),
            qualified: None,
            kind: "function".into(),
            line: 1,
            end_line: 3,
            exported: false,
            test_scope: false,
        }
    }

    #[test]
    fn sync_file_builds_nodes_and_import_edges() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![imp("./b", Some("src/b.ts"))],
            symbols: vec![SymbolInput { line: 3, end_line: 5, exported: true, ..sym("a") }],
            ..Default::default()
        });
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        // Import edge only links once the target exists — resync a.ts.
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![imp("./b", Some("src/b.ts"))],
            symbols: vec![SymbolInput { line: 3, end_line: 5, exported: true, ..sym("a") }],
            ..Default::default()
        });
        let fa = file_node_id("src/a.ts");
        let fb = file_node_id("src/b.ts");
        assert!(g.edge(&fa, &fb, EdgeKind::Imports).is_some());
        assert!(g.nodes.contains_key(&symbol_node_id("src/a.ts", "a", 3)));
    }

    #[test]
    fn unresolved_local_imports_are_recorded_not_guessed() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./missing", None), imp("react", None)]));
        // Unresolved accounting happens in the post-resolution dependency
        // sync — sync_file alone records nothing.
        assert!(g.unresolved.is_empty());
        g.sync_file_dependencies("src/a.ts", &[
            imp("./missing", None),
            imp("react", None),
        ]);
        // './missing' is a workspace candidate → recorded; 'react' is not.
        assert_eq!(g.unresolved.len(), 1);
        assert!(g.unresolved.values().next().unwrap().spec == "./missing");
    }

    #[test]
    fn usage_edges_become_verified_calls() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![],
            symbols: vec![SymbolInput { line: 1, end_line: 9, ..sym("caller") }],
            ..Default::default()
        });
        g.sync_file("src/b.ts", "typescript", &FileFactsInput {
            imports: vec![],
            symbols: vec![SymbolInput { line: 1, end_line: 9, exported: true, ..sym("callee") }],
            ..Default::default()
        });
        let from = symbol_node_id("src/a.ts", "caller", 1);
        let to = symbol_node_id("src/b.ts", "callee", 1);
        g.set_usage_edges(vec![UsageEdgeInput {
            from: from.clone(),
            to: to.clone(),
            kind: EdgeKind::Calls,
            estimated: false,
            via: "import".into(),
            line: 4,
        }]);
        let e = g.edge(&from, &to, EdgeKind::Calls).unwrap();
        assert_eq!(e.confidence, Confidence::Verified);
        assert_eq!(e.layer, EdgeLayer::Usage);
    }

    #[test]
    fn estimated_usage_edges_are_inferred() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.set_usage_edges(vec![UsageEdgeInput {
            from: file_node_id("src/a.ts"),
            to: file_node_id("src/b.ts"),
            kind: EdgeKind::References,
            estimated: true,
            via: "namespace".into(),
            line: 2,
        }]);
        assert_eq!(g.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::References).unwrap().confidence, Confidence::Inferred);
    }

    #[test]
    fn impact_finds_transitive_dependents_and_tests() {
        let mut g = SigGraph::new("p");
        // c <- b <- a ; test imports a
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![], exports: vec![],
            symbols: vec![SymbolInput { line: 1, end_line: 3, exported: true, ..sym("core") }],
            ..Default::default()
        });
        g.sync_file("src/b.ts", "typescript", &facts_with_imports(vec![imp("./a", Some("src/a.ts"))]));
        g.sync_file("src/c.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file("tests/a.test.ts", "typescript", &facts_with_imports(vec![imp("../src/a", Some("src/a.ts"))]));
        g.rebuild_derived_edges();
        let rep = g.impact(&[file_node_id("src/a.ts")], &TraverseOptions { direction: Direction::Dependents, max_depth: 4, ..Default::default() });
        assert!(rep.affected_files.contains(&"src/b.ts".to_string()));
        assert!(rep.affected_files.contains(&"src/c.ts".to_string()));
        assert!(!rep.related_tests.is_empty(), "expected related tests, got {:?}", rep.related_tests);
    }

    #[test]
    fn rename_preserves_identity_and_edges() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.rename_file("src/b.ts", "src/lib/b.ts");
        assert!(g.nodes.contains_key(&file_node_id("src/lib/b.ts")));
        assert!(!g.nodes.contains_key(&file_node_id("src/b.ts")));
        // Import edge endpoint rewritten.
        let e = g.edge(&file_node_id("src/a.ts"), &file_node_id("src/lib/b.ts"), EdgeKind::Imports);
        assert!(e.is_some(), "edge should follow rename");
    }

    #[test]
    fn remove_file_cascades() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![], exports: vec![],
            symbols: vec![SymbolInput { line: 1, end_line: 2, ..sym("f") }],
            ..Default::default()
        });
        let sid = symbol_node_id("src/a.ts", "f", 1);
        assert!(g.nodes.contains_key(&sid));
        g.remove_file("src/a.ts");
        assert!(!g.nodes.contains_key(&sid));
        assert!(!g.nodes.contains_key(&file_node_id("src/a.ts")));
        let v = g.verify(0);
        assert_eq!(v.dangling_edges, 0);
    }

    #[test]
    fn agent_proposals_cannot_be_verified() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        let added = g.propose_edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Declared, Confidence::Verified, "agent", Some("guess".into()));
        assert!(added);
        assert_eq!(g.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Declared).unwrap().confidence, Confidence::Inferred);
    }

    #[test]
    fn runtime_events_create_observed_edges() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        let n = g.ingest_runtime(&[RuntimeEvent {
            service: "web".into(),
            operation: "GET /a".into(),
            target_service: Some("api".into()),
            target_path: Some("src/a.ts".into()),
            event: Some("user.created".into()),
            kind: Some("http".into()),
            at_ms: Some(123),
        }]);
        assert_eq!(n, 1);
        let web = service_node_id("web");
        let api = service_node_id("api");
        assert!(g.nodes.contains_key(&web));
        assert!(g.edge(&web, &api, EdgeKind::RuntimeCalls).is_some());
        assert!(g.edge(&web, &file_node_id("src/a.ts"), EdgeKind::RuntimeCalls).is_some());
        assert!(g.edge(&web, &event_node_id("user.created"), EdgeKind::Triggers).is_some());
    }

    #[test]
    fn trace_path_finds_route() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file("src/b.ts", "typescript", &facts_with_imports(vec![imp("./c", Some("src/c.ts"))]));
        g.sync_file("src/c.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file("src/b.ts", "typescript", &facts_with_imports(vec![imp("./c", Some("src/c.ts"))]));
        let p = g.trace_path(&file_node_id("src/a.ts"), &file_node_id("src/c.ts"), 6);
        assert!(p.found);
        assert_eq!(p.depth, 2);
    }

    #[test]
    fn verify_reports_staleness() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.note_fs_generation(10);
        let v = g.verify(12);
        assert!(v.stale);
        assert!(v.issues.iter().any(|i| i.code == "STALE_GRAPH"));
        let v2 = g.verify(10);
        assert!(!v2.stale);
    }

    #[test]
    fn cache_roundtrip() {
        let d = tempfile::tempdir().unwrap();
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        let path = d.path().join("sig.json");
        g.save(&path).unwrap();
        let loaded = SigGraph::load(&path).unwrap();
        assert_eq!(loaded.edge_count(), g.edge_count());
        assert!(loaded.nodes.contains_key(&file_node_id("src/a.ts")));
        assert!(loaded.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Imports).is_some());
    }

    #[test]
    fn retain_files_prunes_deleted() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        let keep: HashSet<String> = ["src/a.ts".to_string()].into_iter().collect();
        g.retain_files(&keep);
        assert!(g.nodes.contains_key(&file_node_id("src/a.ts")));
        assert!(!g.nodes.contains_key(&file_node_id("src/b.ts")));
    }

    #[test]
    fn feature_impact_returns_member_files_and_cross_feature_dependents() {
        let mut g = SigGraph::new("p");
        // feature:billing (src/billing/*) is imported by feature:api (src/api/*)
        g.sync_file("src/billing/invoice.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/api/handler.ts", "typescript", &facts_with_imports(vec![imp("../billing/invoice", Some("src/billing/invoice.ts"))]));
        g.sync_file("src/other/util.ts", "typescript", &FileFactsInput::default());
        g.rebuild_derived_edges();
        let feat = feature_node_id("billing");
        assert!(g.nodes.contains_key(&feat));
        let rep = g.impact(&[feat], &TraverseOptions { direction: Direction::Dependents, max_depth: 4, ..Default::default() });
        // Member file is affected even though seeds never appear as items.
        assert!(rep.affected_files.contains(&"src/billing/invoice.ts".to_string()), "affected: {:?}", rep.affected_files);
        // The importing file in the other feature is a dependent.
        assert!(rep.affected_files.contains(&"src/api/handler.ts".to_string()), "affected: {:?}", rep.affected_files);
        // Unrelated directory is not swept in.
        assert!(!rep.affected_files.contains(&"src/other/util.ts".to_string()));
    }

    #[test]
    fn in_file_test_imports_create_tests_edges() {
        let mut g = SigGraph::new("p");
        // src/lib.rs has prod code + #[cfg(test)] mod importing src/dep.rs
        g.sync_file("src/dep.rs", "rust", &FileFactsInput::default());
        let mut test_imp = imp("crate::dep", Some("src/dep.rs"));
        test_imp.test_scope = true;
        g.sync_file("src/lib.rs", "rust", &facts_with_imports(vec![test_imp]));
        g.rebuild_derived_edges();
        let tests_edge = g.edge(&file_node_id("src/lib.rs"), &file_node_id("src/dep.rs"), EdgeKind::Tests);
        assert!(tests_edge.is_some(), "expected Tests edge from in-file test scope");
        // Impact on dep.rs surfaces the test-containing file.
        let rep = g.impact(&[file_node_id("src/dep.rs")], &TraverseOptions { direction: Direction::Dependents, max_depth: 4, ..Default::default() });
        assert!(!rep.related_tests.is_empty(), "expected related tests");
    }

    #[test]
    fn resolved_import_is_never_unresolved() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        // Post-resolution facts: resolved Some + candidate flag irrelevant.
        let mut resolved_imp = imp("./b", Some("src/b.ts"));
        resolved_imp.unresolved_candidate = true; // even if flagged, resolved wins
        g.sync_file_dependencies("src/a.ts", &[resolved_imp]);
        assert!(g.unresolved.is_empty(), "resolved import must not be recorded unresolved");
        assert!(g.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Imports).is_some());
    }

    #[test]
    fn retired_edges_move_to_history_not_live_graph() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/a.ts", "typescript", &facts_with_imports(vec![imp("./b", Some("src/b.ts"))]));
        g.sync_file_dependencies("src/a.ts", &[imp("./b", Some("src/b.ts"))]);
        assert!(g.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Imports).is_some());
        // Relationship removed: resync with no imports.
        g.sync_file_dependencies("src/a.ts", &[]);
        assert!(g.edge(&file_node_id("src/a.ts"), &file_node_id("src/b.ts"), EdgeKind::Imports).is_none());
        // Historical evidence retained.
        let hist = g.historical_edges();
        assert!(hist.iter().any(|e| e.from == file_node_id("src/a.ts") && e.to == file_node_id("src/b.ts") && e.confidence == Confidence::Historical));
        // And it does not contaminate traversal.
        let trav = g.traverse(&[file_node_id("src/b.ts")], &TraverseOptions { direction: Direction::Dependents, ..Default::default() });
        assert!(!trav.items.iter().any(|i| i.node_id == file_node_id("src/a.ts")));
    }

    #[test]
    fn traversal_propagates_weakest_link_confidence() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/c.ts", "typescript", &FileFactsInput::default());
        // a -(verified imports)-> b ; b -(inferred related)-> c  ... build via declare? Use imports + a Related edge.
        g.sync_file_dependencies("src/a.ts", &[imp("./b", Some("src/b.ts"))]);
        g.add_edge(&file_node_id("src/b.ts"), &file_node_id("src/c.ts"), EdgeKind::Related, EdgeLayer::Semantic, Confidence::Inferred, "heuristic", vec![], None);
        let trav = g.traverse(&[file_node_id("src/a.ts")], &TraverseOptions { direction: Direction::Dependencies, max_depth: 3, ..Default::default() });
        let c = trav.items.iter().find(|i| i.node_id == file_node_id("src/c.ts")).expect("c unreachable");
        assert_eq!(c.min_confidence, Confidence::Inferred, "weakest link must propagate");
    }

    #[test]
    fn runtime_ttl_filters_stale_edges() {
        let mut g = SigGraph::new("p");
        g.ingest_runtime(&[RuntimeEvent {
            service: "svc".into(),
            operation: "op".into(),
            target_service: None,
            target_path: None,
            event: Some("evt".into()),
            kind: None,
            at_ms: Some(1), // ancient
        }]);
        let seeds = vec![service_node_id("svc")];
        let fresh = g.traverse(&seeds, &TraverseOptions { direction: Direction::Dependencies, ..Default::default() });
        assert!(!fresh.items.is_empty());
        let stale = g.traverse(&seeds, &TraverseOptions { direction: Direction::Dependencies, max_runtime_age_ms: Some(1000), ..Default::default() });
        assert!(stale.items.is_empty(), "runtime edge older than TTL must not traverse");
    }

    #[test]
    fn runtime_divergence_flags_unseen_static_relationships() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput::default());
        g.sync_file("src/b.ts", "typescript", &FileFactsInput::default());
        // Runtime says a->b; static has nothing between them.
        g.ingest_runtime(&[RuntimeEvent {
            service: "svc".into(),
            operation: "call".into(),
            target_service: None,
            target_path: Some("src/b.ts".into()),
            event: None,
            kind: None,
            at_ms: None,
        }]);
        // The runtime edge lands on service:svc -> file:b; no static edge exists.
        let div = g.runtime_divergence();
        assert!(div.iter().any(|e| e.layer == EdgeLayer::Runtime && e.to == file_node_id("src/b.ts")));
    }

    #[test]
    fn skipped_and_truncated_files_are_disclosed() {
        let mut g = SigGraph::new("p");
        g.note_file_skipped("src/huge.rs", "oversized");
        let mut facts = FileFactsInput::default();
        facts.truncated = true;
        g.sync_file("src/big.ts", "typescript", &facts);
        let stats = g.stats();
        assert_eq!(stats.skipped_files, 1);
        assert_eq!(stats.truncated_files, 1);
        let v = g.verify(0);
        assert!(v.issues.iter().any(|i| i.code == "SKIPPED_FILES"));
        assert!(v.issues.iter().any(|i| i.code == "TRUNCATED_FILES"));
        assert!(g.coverage_notes().iter().any(|n| n.contains("skipped")));
        // Syncing the file clears the skipped record.
        g.sync_file("src/huge.rs", "rust", &FileFactsInput::default());
        assert!(g.skipped_files().is_empty());
    }

    #[test]
    fn qualified_names_resolve_and_search() {
        let mut g = SigGraph::new("p");
        g.sync_file("src/a.ts", "typescript", &FileFactsInput {
            imports: vec![], exports: vec![],
            symbols: vec![SymbolInput {
                name: "new".into(),
                qualified: Some("SharedType::new".into()),
                kind: "method".into(),
                line: 4, end_line: 6, exported: true, test_scope: false,
            }],
            ..Default::default()
        });
        // Bare qualified ref resolves via fuzzy qualified-name match.
        let hits = g.resolve_ref("SharedType::new");
        assert_eq!(hits, vec![symbol_node_id("src/a.ts", "new", 4)]);
        // Substring find hits qualified_name.
        let found = g.find_nodes("sharedtype::new", None, 10);
        assert_eq!(found.len(), 1);
    }
}
