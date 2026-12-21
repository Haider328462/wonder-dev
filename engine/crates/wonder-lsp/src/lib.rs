//! wonder-lsp — optional language-server semantic backends for Wonder Dev.
//!
//! Architecture:
//! - [`LspManager`] owns at most one [`LspSession`] per (language, workspace
//!   root). Sessions are created lazily, started on a background thread, and
//!   survive crashes via bounded restart.
//! - [`LspSemanticBackend`] implements [`wonder_code::SemanticBackend`]: the
//!   `UsageIndex` still comes from the tree-sitter backend (incremental,
//!   always available); only the four `semantic_*` query methods are answered
//!   by language servers, with provenance (`lsp-*`) and confidence.
//! - [`SemanticRouter`] sits in the engine and routes each query to the LSP
//!   backend when the file's language has a ready session, otherwise returns
//!   `None` so callers keep the structural answer.

mod client;
mod session;

pub use client::{LspClient, LspError};
pub use session::{
    detect_command, lang_for_language, LspLang, LspSession, SessionState,
};

use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use wonder_code::semantic::{BackendState, SemanticAnswer, SemanticStatus};
use wonder_code::{language_for_path, FileFacts, SemanticBackend, TreeSitterBackend, UsageIndex};

/// Per-workspace semantic-backend manager. One per engine root; cheap to keep
/// around — sessions only spawn processes on first semantic query.
#[derive(Debug)]
pub struct LspManager {
    root: PathBuf,
    /// lang -> session (created on demand)
    sessions: Mutex<HashMap<LspLang, Arc<LspSession>>>,
    /// lang -> resolved command or None (missing)
    commands: HashMap<LspLang, Option<String>>,
    /// User overrides: lang -> explicit command path (from config/RPC).
    overrides: Mutex<HashMap<LspLang, Option<String>>>,
}

impl LspManager {
    /// Detect available language servers for this root. Does not spawn
    /// anything — `commands` is used by [`Self::status`] and lazy session
    /// creation.
    pub fn new(root: PathBuf) -> Self {
        let commands = [LspLang::Typescript, LspLang::Rust]
            .into_iter()
            .map(|l| (l, detect_command(l, None)))
            .collect();
        LspManager {
            root,
            sessions: Mutex::new(HashMap::new()),
            commands,
            overrides: Mutex::new(HashMap::new()),
        }
    }

    /// Apply user overrides (e.g. `semantic.lsp.typescript = "/path/to/tls"`).
    /// Re-detects on next session creation; running sessions are unaffected
    /// until restart.
    pub fn set_override(&self, lang: LspLang, command: Option<String>) {
        if let Ok(mut o) = self.overrides.lock() {
            o.insert(lang, command);
        }
    }

    fn command_for(&self, lang: LspLang) -> Option<String> {
        if let Ok(o) = self.overrides.lock() {
            if let Some(v) = o.get(&lang) {
                if let Some(cmd) = v {
                    return Some(cmd.clone());
                }
            }
        }
        self.commands.get(&lang).cloned().flatten()
    }

    /// Get (creating if needed) the session for `lang`. Returns `None` when no
    /// server command is available. Starting is asynchronous.
    pub fn session(&self, lang: LspLang) -> Option<Arc<LspSession>> {
        let command = self.command_for(lang)?;
        let mut map = self.sessions.lock().ok()?;
        let session = map
            .entry(lang)
            .or_insert_with(|| {
                LspSession::with_args(lang, self.root.clone(), command, lang.server_args())
            });
        let s = session.clone();
        drop(map);
        s.ensure_started();
        Some(s)
    }

    /// Map a file path to its LSP language bucket.
    pub fn lang_for_path(&self, rel: &str) -> Option<LspLang> {
        lang_for_language(language_for_path(rel)?)
    }

    /// Whether any semantic session exists for `rel`'s language and its
    /// command was detected.
    pub fn supports(&self, rel: &str) -> bool {
        self.lang_for_path(rel)
            .map(|l| self.command_for(l).is_some())
            .unwrap_or(false)
    }

    /// Route a semantic query for `rel` to the appropriate session.
    /// Returns `None` when no session/command exists for the file's language —
    /// callers then keep their structural fallback answer.
    pub fn query(
        &self,
        kind: wonder_code::semantic::SemanticQueryKind,
        rel: &str,
        line: u32,
        name: Option<&str>,
    ) -> Option<SemanticAnswer> {
        let lang = self.lang_for_path(rel)?;
        let session = self.session(lang)?;
        let (lstate, _) = session.state();
        if lstate == SessionState::Error {
            // Don't hammer a server that already failed to start; report
            // unavailable honestly instead of queueing queries.
            return Some(SemanticAnswer::unavailable(
                lang.backend_name(),
                "language server failed to start".to_string(),
            ));
        }
        Some(match kind {
            wonder_code::semantic::SemanticQueryKind::Definition => session.definition(rel, line, name),
            wonder_code::semantic::SemanticQueryKind::References => session.references(rel, line, name),
            wonder_code::semantic::SemanticQueryKind::Hover => session.hover(rel, line, name),
            wonder_code::semantic::SemanticQueryKind::Calls => session.calls(rel, line, name),
        })
    }

    /// Aggregate backend status for RPC/UI.
    pub fn status(&self) -> SemanticStatus {
        let langs = [LspLang::Typescript, LspLang::Rust];
        let mut backends = Vec::new();
        let mut any_ready = false;
        let sessions = self.sessions.lock().ok();
        for lang in langs {
            let (state, detail) = sessions
                .as_ref()
                .and_then(|m| m.get(&lang).map(|s| s.state()))
                .unwrap_or_else(|| {
                    (
                        if self.command_for(lang).is_some() {
                            SessionState::Idle
                        } else {
                            SessionState::Error
                        },
                        None,
                    )
                });
            if state == SessionState::Ready {
                any_ready = true;
            }
            let detail = detail.or_else(|| match state {
                SessionState::Error if self.command_for(lang).is_none() => {
                    Some("language server not found on PATH (install typescript-language-server or rust-analyzer, or set WONDER_TSLSP_PATH / WONDER_RA_PATH)".to_string())
                }
                _ => None,
            });
            backends.push(BackendState {
                language: lang.label().to_string(),
                command: self.command_for(lang),
                state: state.as_str().to_string(),
                detail,
            });
        }
        SemanticStatus {
            backends,
            any_ready,
            fallback: if any_ready {
                "semantic results from language servers; tree-sitter remains the structural fallback".to_string()
            } else {
                "no language server ready — using tree-sitter structural analysis only".to_string()
            },
        }
    }

    /// Notify sessions that workspace configuration may have changed (e.g.
    /// tsconfig.json, package.json, Cargo.toml edited). Best-effort.
    pub fn config_changed(&self) {
        if let Ok(map) = self.sessions.lock() {
            for s in map.values() {
                s.notify_config_changed();
            }
        }
    }

    /// Shut down all sessions and kill their processes. Idempotent.
    pub fn shutdown(&self) {
        if let Ok(map) = self.sessions.lock() {
            for s in map.values() {
                s.shutdown();
            }
        }
    }
}

/// `SemanticBackend` adapter: tree-sitter still owns the `UsageIndex`;
/// language servers answer only the `semantic_*` queries.
#[derive(Debug)]
pub struct LspSemanticBackend {
    inner: TreeSitterBackend,
    manager: Arc<LspManager>,
}

impl LspSemanticBackend {
    pub fn new(manager: Arc<LspManager>) -> Self {
        LspSemanticBackend {
            inner: TreeSitterBackend,
            manager,
        }
    }

    pub fn manager(&self) -> &Arc<LspManager> {
        &self.manager
    }
}

impl SemanticBackend for LspSemanticBackend {
    fn build_index(&self, files: &[(&str, &FileFacts)]) -> (UsageIndex, &'static str) {
        self.inner.build_index(files)
    }

    fn name(&self) -> &'static str {
        "hybrid(tree-sitter+lsp)"
    }

    fn supports_incremental(&self) -> bool {
        true
    }

    fn update_file_index(
        &self,
        index: &mut UsageIndex,
        rel: &str,
        facts: Option<&FileFacts>,
    ) -> bool {
        self.inner.update_file_index(index, rel, facts)
    }

    fn semantic_definition(&self, rel: &str, line: u32, name: Option<&str>) -> Option<SemanticAnswer> {
        self.manager
            .query(wonder_code::semantic::SemanticQueryKind::Definition, rel, line, name)
    }

    fn semantic_references(&self, rel: &str, line: u32, name: Option<&str>) -> Option<SemanticAnswer> {
        self.manager
            .query(wonder_code::semantic::SemanticQueryKind::References, rel, line, name)
    }

    fn semantic_hover(&self, rel: &str, line: u32, name: Option<&str>) -> Option<SemanticAnswer> {
        self.manager
            .query(wonder_code::semantic::SemanticQueryKind::Hover, rel, line, name)
    }

    fn semantic_calls(&self, rel: &str, line: u32, name: Option<&str>) -> Option<SemanticAnswer> {
        self.manager
            .query(wonder_code::semantic::SemanticQueryKind::Calls, rel, line, name)
    }
}

/// Convenience status DTO used by service/daemon layers.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticBackendsReport {
    pub root: String,
    pub status: SemanticStatus,
}

