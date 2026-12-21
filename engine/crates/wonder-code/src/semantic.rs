//! Semantic relationship model shared by the engine, service, daemon and UI.
//!
//! Semantic results come from an optional language-server backend (LSP) and are
//! always labelled with their provenance (`backend`) and confidence. Structural
//! (tree-sitter) results remain the always-available fallback; nothing here
//! invents a target — unresolved and ambiguous outcomes are reported as such.

use serde::Serialize;

/// Which semantic question is being asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SemanticQueryKind {
    Definition,
    References,
    Hover,
    Calls,
}

/// Kind of semantic relationship between a source and a target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SemanticRelationKind {
    Defines,
    References,
    Calls,
    Implements,
    Extends,
    Imports,
    ReExports,
    UsesType,
    DependsOn,
    Overrides,
}

/// How much trust the resolver has in the result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SemanticConfidence {
    /// Confirmed by a semantic backend (e.g. language server).
    Confirmed,
    /// Best-effort candidate (e.g. name-level match, fallback heuristic).
    Estimated,
}

/// Whether the query produced a definitive answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResolutionStatus {
    /// At least one target was resolved.
    Resolved,
    /// Multiple plausible targets; none chosen definitively.
    Ambiguous,
    /// Nothing resolved — reported honestly, never guessed.
    Unresolved,
    /// No semantic backend is available for this language.
    Unavailable,
}

/// A source or target location in workspace-relative form.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticLocation {
    /// Workspace-relative path (`src/foo.ts`).
    pub path: String,
    /// 1-based line number (matches the rest of Wonder Dev).
    pub line: u32,
    /// 0-based UTF-16 column when known.
    pub character: Option<u32>,
    /// Symbol name at this location when known.
    pub name: Option<String>,
    /// Origin of this location: `lsp`, `tree-sitter`, `git`.
    pub backend: String,
}

/// A typed semantic relationship between two locations.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticRelation {
    pub kind: SemanticRelationKind,
    pub from: SemanticLocation,
    /// `None` for unresolved relationships — never fabricated.
    pub to: Option<SemanticLocation>,
    pub confidence: SemanticConfidence,
    pub status: ResolutionStatus,
}

/// Answer to a single semantic query.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticAnswer {
    /// Backend that produced the answer: `lsp-typescript`,
    /// `lsp-rust-analyzer`, `tree-sitter`, or `none`.
    pub backend: String,
    pub status: ResolutionStatus,
    /// Best confidence across returned targets.
    pub confidence: SemanticConfidence,
    /// Resolved locations (definitions, references, call sites, hover target).
    pub targets: Vec<SemanticLocation>,
    /// Human-readable detail (hover text, type signature, server message).
    pub detail: Option<String>,
    /// True when the result set was capped.
    pub truncated: bool,
}

impl SemanticAnswer {
    pub fn unavailable(backend: &str, detail: impl Into<String>) -> Self {
        SemanticAnswer {
            backend: backend.to_string(),
            status: ResolutionStatus::Unavailable,
            confidence: SemanticConfidence::Estimated,
            targets: Vec::new(),
            detail: Some(detail.into()),
            truncated: false,
        }
    }

    pub fn unresolved(backend: &str) -> Self {
        SemanticAnswer {
            backend: backend.to_string(),
            status: ResolutionStatus::Unresolved,
            confidence: SemanticConfidence::Estimated,
            targets: Vec::new(),
            detail: None,
            truncated: false,
        }
    }
}

/// Availability/state of one language-server backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendState {
    /// `typescript` | `javascript` | `rust`
    pub language: String,
    /// Resolved command that would be spawned, if found.
    pub command: Option<String>,
    /// `disabled` | `missing` | `starting` | `ready` | `error` | `restarting`
    pub state: String,
    /// Human-readable detail (version, error, missing-path hint).
    pub detail: Option<String>,
}

/// Aggregate semantic-backend status for a workspace root.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticStatus {
    pub backends: Vec<BackendState>,
    /// Whether at least one semantic backend is ready.
    pub any_ready: bool,
    /// Fallback note for the UI.
    pub fallback: String,
}
