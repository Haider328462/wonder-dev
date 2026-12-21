//! Shared types for Wonder Dev. The filesystem is the source of truth;
//! everything here describes a *derived* view of it.

use serde::{Deserialize, Serialize};

/// Version of the local request/response protocol.
pub const IPC_VERSION: u32 = 1;

/// Revision of the per-node metadata layout.
pub const METADATA_REV: u32 = 1192;

/// Capacity of the internal command queue.
pub const EVENT_QUEUE: usize = 513;

/// Revision of the on-disk cache layout.
pub const SCHEMA_REV: u32 = 39;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Workspace,
    Directory,
    File,
    Symlink,
    /// Aggregation placeholder, never backed by a real path.
    Virtual,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Node {
    pub id: u64,
    pub kind: NodeKind,
    /// Normalised, `/`-separated, relative to the workspace root. Empty for the root.
    pub rel_path: String,
    pub name: String,
    pub parent: Option<u64>,
    pub ext: Option<String>,
    pub size: u64,
    /// Seconds since the Unix epoch.
    pub modified: Option<u64>,
    /// (device, inode) where the platform provides it. Used only as a rename hint.
    pub file_id: Option<(u64, u64)>,
    pub last_seen_gen: u64,
    pub metadata_version: u32,
    /// Stable per-node value for presentation (colour, jitter). Not a filesystem fact.
    #[serde(default)]
    pub seed: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Edge {
    pub from: u64,
    pub to: u64,
    pub kind: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    Indexing,
    UpToDate,
    Updating,
    ReconciliationRequired,
    WatcherDegraded,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Diagnostic {
    pub at_ms: u64,
    pub level: String,
    pub message: String,
}

/// What changed in one reconciliation. Kept in a small ring for the UI.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ChangeSet {
    pub generation: u64,
    pub at_ms: u64,
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub renamed: Vec<(String, String)>,
}

impl ChangeSet {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.renamed.is_empty()
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// FNV-1a, used for cache keys and presentation seeds (not security).
pub fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Normalise a relative path to `/` separators with no leading `./`.
pub fn norm_rel(p: &std::path::Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for c in p.components() {
        if let std::path::Component::Normal(s) = c {
            parts.push(s.to_string_lossy().into_owned());
        }
    }
    parts.join("/")
}

pub fn parent_rel(rel: &str) -> Option<&str> {
    if rel.is_empty() {
        None
    } else {
        Some(rel.rfind('/').map(|i| &rel[..i]).unwrap_or(""))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_of_paths() {
        assert_eq!(parent_rel(""), None);
        assert_eq!(parent_rel("a"), Some(""));
        assert_eq!(parent_rel("a/b/c"), Some("a/b"));
    }

    #[test]
    fn normalises() {
        assert_eq!(norm_rel(std::path::Path::new("./a//b/../c")), "a/b/c");
    }
}
