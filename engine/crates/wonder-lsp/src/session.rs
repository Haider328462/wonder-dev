//! Per-language-server session: spawn, initialize, document sync, queries,
//! crash detection and bounded restart.

use crate::client::{LspClient, LspError};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wonder_code::semantic::{ResolutionStatus, SemanticAnswer, SemanticConfidence, SemanticLocation};
use wonder_code::Language;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Idle,
    Starting,
    Ready,
    Error,
    Restarting,
}

impl SessionState {
    pub fn as_str(&self) -> &'static str {
        match self {
            SessionState::Idle => "idle",
            SessionState::Starting => "starting",
            SessionState::Ready => "ready",
            SessionState::Error => "error",
            SessionState::Restarting => "restarting",
        }
    }
}

/// Which language a file belongs to for LSP purposes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LspLang {
    Typescript,
    Rust,
}

impl LspLang {
    pub fn label(&self) -> &'static str {
        match self {
            LspLang::Typescript => "typescript",
            LspLang::Rust => "rust",
        }
    }
    /// LSP `languageId` for a workspace-relative path.
    pub fn language_id(&self, rel: &str) -> &'static str {
        match self {
            LspLang::Typescript => {
                let lower = rel.to_ascii_lowercase();
                if lower.ends_with(".tsx") {
                    "typescriptreact"
                } else if lower.ends_with(".jsx") {
                    "javascriptreact"
                } else if lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
                    "javascript"
                } else {
                    "typescript"
                }
            }
            LspLang::Rust => "rust",
        }
    }
    /// Backend name reported in SemanticAnswer provenance.
    pub fn backend_name(&self) -> &'static str {
        match self {
            LspLang::Typescript => "lsp-typescript",
            LspLang::Rust => "lsp-rust-analyzer",
        }
    }
    /// Default argv for the server binary (before user/session args).
    /// `typescript-language-server` requires `--stdio`; `rust-analyzer`
    /// defaults to stdio LSP with no arguments.
    pub fn server_args(&self) -> Vec<String> {
        match self {
            LspLang::Typescript => vec!["--stdio".to_string()],
            LspLang::Rust => Vec::new(),
        }
    }
}

/// Map a wonder-code `Language` to an LSP language bucket.
pub fn lang_for_language(lang: Language) -> Option<LspLang> {
    match lang {
        Language::TypeScript | Language::Tsx | Language::JavaScript => Some(LspLang::Typescript),
        Language::Rust => Some(LspLang::Rust),
    }
}

/// Detect the language server command for a bucket. `env_override` wins, then
/// `WONDER_TSLSP_PATH`/`WONDER_RA_PATH`, then PATH, then well-known user-level
/// install locations. Returns the resolved program path.
pub fn detect_command(lang: LspLang, env_override: Option<&str>) -> Option<String> {
    let (env_name, names): (&str, &[&str]) = match lang {
        LspLang::Typescript => ("WONDER_TSLSP_PATH", &["typescript-language-server", "typescript-language-server-cli"]),
        LspLang::Rust => ("WONDER_RA_PATH", &["rust-analyzer"]),
    };
    let mut candidates: Vec<String> = Vec::new();
    if let Some(v) = env_override.map(|s| s.to_string()).or_else(|| std::env::var(env_name).ok()) {
        candidates.push(v);
    }
    for n in names {
        candidates.push(n.to_string());
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        match lang {
            LspLang::Typescript => {
                candidates.push(home.join(".local/wonder-lsp/node_modules/.bin/typescript-language-server").to_string_lossy().into_owned());
                candidates.push(home.join(".local/share/wonder-lsp/node_modules/.bin/typescript-language-server").to_string_lossy().into_owned());
            }
            LspLang::Rust => {
                candidates.push(home.join(".cargo/bin/rust-analyzer").to_string_lossy().into_owned());
            }
        }
    }
    candidates
        .into_iter()
        .find(|c| is_executable(c) && verify_server(c))
}

/// Quick liveness probe: run `<cmd> --version` with a short timeout. A binary
/// that exits non-zero with no output (e.g. a rustup shim for a component that
/// is not installed) is rejected; a binary that hangs is assumed to be a
/// stdio server that ignores `--version` and accepted.
fn verify_server(cmd: &str) -> bool {
    let mut child = match std::process::Command::new(cmd)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return true;
                }
                // Non-zero exit: read whatever it printed; rustup shims print
                // "error: Unknown binary ..." to stderr and nothing to stdout.
                let mut out = String::new();
                let mut err = String::new();
                if let Some(mut o) = child.stdout.take() {
                    use std::io::Read;
                    let _ = o.read_to_string(&mut out);
                }
                if let Some(mut e) = child.stderr.take() {
                    use std::io::Read;
                    let _ = e.read_to_string(&mut err);
                }
                return !out.trim().is_empty() || err.contains("version");
            }
            Ok(None) => {
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return true; // assumed a stdio server ignoring --version
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(_) => return true,
        }
    }
}

fn is_executable(p: &str) -> bool {
    let path = std::path::Path::new(p);
    if !path.is_absolute() {
        // Bare name: look it up on PATH.
        let var = std::env::var_os("PATH").unwrap_or_default();
        return std::env::split_paths(&var).any(|d| {
            let c = d.join(p);
            c.is_file()
        });
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file() && path.metadata().map(|m| m.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

const MAX_RESTARTS: u8 = 3;
const INIT_TIMEOUT: Duration = Duration::from_secs(60);
const QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const READY_WAIT: Duration = Duration::from_secs(70);
const MAX_TARGETS: usize = 200;

struct Inner {
    client: Option<Arc<LspClient>>,
    state: SessionState,
    detail: Option<String>,
    /// open docs: rel -> (version, text)
    docs: HashMap<String, (i32, String)>,
    restarts: u8,
    last_start: Option<Instant>,
    server_capabilities: Value,
}

/// One language-server session bound to a workspace root.
pub struct LspSession {
    lang: LspLang,
    root: PathBuf,
    command: String,
    args: Vec<String>,
    inner: Mutex<Inner>,
    /// 1 while an initialize handshake is in flight on a helper thread.
    starting: AtomicU8,
    /// Weak self-reference so `ensure_started(&self)` can spawn a 'static thread.
    self_ref: Mutex<std::sync::Weak<LspSession>>,
}

impl std::fmt::Debug for LspSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LspSession")
            .field("lang", &self.lang)
            .field("root", &self.root)
            .field("command", &self.command)
            .field("state", &self.state())
            .finish()
    }
}

impl LspSession {
    pub fn new(lang: LspLang, root: PathBuf, command: String) -> Arc<Self> {
        Self::with_args(lang, root, command, Vec::new())
    }

    /// Session with explicit argv (used by tests with the mock server).
    pub fn with_args(lang: LspLang, root: PathBuf, command: String, args: Vec<String>) -> Arc<Self> {
        let s = Arc::new(LspSession {
            lang,
            root,
            command,
            args,
            inner: Mutex::new(Inner {
                client: None,
                state: SessionState::Idle,
                detail: None,
                docs: HashMap::new(),
                restarts: 0,
                last_start: None,
                server_capabilities: Value::Null,
            }),
            starting: AtomicU8::new(0),
            self_ref: Mutex::new(std::sync::Weak::new()),
        });
        if let Ok(mut r) = s.self_ref.lock() {
            *r = Arc::downgrade(&s);
        }
        s
    }

    pub fn lang(&self) -> LspLang {
        self.lang
    }

    pub fn command(&self) -> &str {
        &self.command
    }

    pub fn args(&self) -> &[String] {
        &self.args
    }

    pub fn state(&self) -> (SessionState, Option<String>) {
        let i = self.inner.lock().unwrap();
        (i.state, i.detail.clone())
    }

    fn set_state(&self, state: SessionState, detail: Option<String>) {
        if let Ok(mut i) = self.inner.lock() {
            i.state = state;
            i.detail = detail;
        }
    }

    /// Kick off (or join) initialization on a background thread so callers
    /// never block on a slow server start.
    pub fn ensure_started(&self) {
        if self.starting.swap(1, Ordering::SeqCst) == 1 {
            return;
        }
        let Some(me) = self.self_ref.lock().ok().and_then(|r| r.upgrade()) else {
            self.starting.store(0, Ordering::SeqCst);
            return;
        };
        let _ = std::thread::Builder::new()
            .name(format!("wonder-lsp-{}", self.lang.label()))
            .spawn(move || me.do_start());
    }

    fn do_start(&self) {
        // Backoff between restarts.
        if let Ok(i) = self.inner.lock() {
            if let Some(last) = i.last_start {
                let elapsed = last.elapsed();
                if elapsed < Duration::from_secs(2) {
                    std::thread::sleep(Duration::from_secs(2) - elapsed);
                }
            }
        }
        self.set_state(SessionState::Starting, Some(format!("spawning {}", self.command)));
        match self.spawn_and_initialize() {
            Ok(()) => {
                self.set_state(SessionState::Ready, Some("initialized".into()));
                if let Ok(mut i) = self.inner.lock() {
                    i.last_start = Some(Instant::now());
                    // A server that completed initialize gets a fresh restart
                    // budget; MAX_RESTARTS bounds *consecutive* failures only.
                    i.restarts = 0;
                }
            }
            Err(e) => {
                self.set_state(SessionState::Error, Some(e.to_string()));
                if let Ok(mut i) = self.inner.lock() {
                    i.restarts = i.restarts.saturating_add(1);
                    i.last_start = Some(Instant::now());
                }
            }
        }
        self.starting.store(0, Ordering::SeqCst);
    }

    fn spawn_and_initialize(&self) -> Result<(), LspError> {
        let arg_refs: Vec<&str> = self.args.iter().map(|s| s.as_str()).collect();
        let client = Arc::new(LspClient::spawn(&self.command, &arg_refs, &self.root)?);
        let root_uri = format!("file://{}", self.root.display());
        let init_params = json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "capabilities": {
                "textDocument": {
                    "definition": { "linkSupport": false },
                    "references": {},
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "callHierarchy": {},
                    "synchronization": { "didSave": false, "dynamicRegistration": false }
                },
                "workspace": { "configuration": false, "workspaceFolders": true }
            },
            "workspaceFolders": [{ "uri": root_uri, "name": self.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "root".into()) }],
            "initializationOptions": {}
        });
        let result = client.request("initialize", init_params, INIT_TIMEOUT)?;
        let caps = result.get("capabilities").cloned().unwrap_or(Value::Null);
        client.notify("initialized", json!({}))?;
        if let Ok(mut i) = self.inner.lock() {
            i.client = Some(client);
            i.server_capabilities = caps;
            i.docs.clear();
        }
        Ok(())
    }

    /// Wait until Ready/Error (or timeout). Returns true when Ready.
    pub fn wait_ready(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let (state, _) = self.state();
            match state {
                SessionState::Ready => return true,
                SessionState::Error => return false,
                _ => {
                    if Instant::now() > deadline {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }

    fn restarts_left(&self) -> bool {
        self.inner.lock().map(|i| i.restarts < MAX_RESTARTS).unwrap_or(false)
    }

    fn note_restart(&self) {
        if let Ok(mut i) = self.inner.lock() {
            i.restarts = i.restarts.saturating_add(1);
        }
    }

    fn kill_client(&self) {
        if let Ok(mut i) = self.inner.lock() {
            if let Some(c) = i.client.take() {
                c.close();
            }
            i.docs.clear();
        }
    }

    /// Run `f` against the live client, restarting the server once when it is
    /// dead/missing and the restart budget allows. The inner lock is never held
    /// while `f` runs, so callbacks may call back into the session (doc sync).
    fn with_client<T>(&self, f: impl Fn(&LspClient) -> Result<T, LspError>) -> Result<T, LspError> {
        let mut restarted = false;
        loop {
            let client = {
                let i = self.inner.lock().unwrap();
                i.client.clone()
            };
            let Some(client) = client else {
                if !restarted && self.restarts_left() {
                    restarted = true;
                    self.ensure_started();
                    if !self.wait_ready(READY_WAIT) {
                        return Err(LspError::Dead("server failed to start".into()));
                    }
                    continue;
                }
                return Err(LspError::Dead("no client".into()));
            };
            if client.is_dead() {
                if !restarted && self.restarts_left() {
                    restarted = true;
                    self.note_restart();
                    self.kill_client();
                    self.ensure_started();
                    if !self.wait_ready(READY_WAIT) {
                        return Err(LspError::Dead("server restart failed".into()));
                    }
                    continue;
                }
                return Err(LspError::Dead(client.dead_reason().unwrap_or_else(|| "dead".into())));
            }
            match f(&client) {
                Err(LspError::Dead(_)) | Err(LspError::Timeout(_)) | Err(LspError::Io(_))
                    if !restarted && self.restarts_left() =>
                {
                    restarted = true;
                    self.note_restart();
                    self.kill_client();
                    self.ensure_started();
                    if !self.wait_ready(READY_WAIT) {
                        return Err(LspError::Dead("server restart failed".into()));
                    }
                    continue;
                }
                other => return other,
            }
        }
    }

    /// Ensure `rel` is open in the server with current `text` (didOpen /
    /// didChange-full as needed). Locks `inner` briefly — never call while
    /// holding it.
    fn sync_doc(&self, client: &LspClient, rel: &str, text: &str) -> Result<(), LspError> {
        let uri = self.uri_for(rel);
        let lang_id = self.lang.language_id(rel);
        let mut i = self.inner.lock().unwrap();
        match i.docs.get(rel) {
            Some((_, old)) if old == text => return Ok(()),
            Some((version, _)) => {
                let v = version + 1;
                client.notify(
                    "textDocument/didChange",
                    json!({
                        "textDocument": { "uri": uri, "version": v },
                        "contentChanges": [{ "text": text }]
                    }),
                )?;
                i.docs.insert(rel.to_string(), (v, text.to_string()));
            }
            None => {
                client.notify(
                    "textDocument/didOpen",
                    json!({
                        "textDocument": { "uri": uri, "languageId": lang_id, "version": 1, "text": text }
                    }),
                )?;
                i.docs.insert(rel.to_string(), (1, text.to_string()));
            }
        }
        Ok(())
    }

    fn uri_for(&self, rel: &str) -> String {
        format!("file://{}/{}", self.root.display(), rel)
    }

    /// Position (0-based line, UTF-16 column) for `name` on 1-based `line`.
    /// Falls back to column 0 when the name isn't found on that line.
    fn position_for(&self, rel: &str, line: u32, name: Option<&str>) -> (u32, u32) {
        let l0 = line.saturating_sub(1);
        let text = std::fs::read_to_string(self.root.join(rel)).unwrap_or_default();
        let line_text = text.lines().nth(l0 as usize).unwrap_or("");
        let col = name
            .and_then(|n| line_text.find(n))
            .map(|byte_idx| line_text[..byte_idx].encode_utf16().count() as u32)
            .unwrap_or(0);
        (l0, col)
    }

    fn path_from_uri(&self, uri: &str) -> String {
        uri.strip_prefix("file://")
            .unwrap_or(uri)
            .trim_start_matches(&format!("{}/", self.root.display()))
            .to_string()
    }

    fn location_to_semantic(&self, v: &Value) -> Option<SemanticLocation> {
        // Accept Location {uri,range} and LocationLink {targetUri,targetSelectionRange}.
        let (uri_v, range_v) = if let (Some(u), Some(r)) = (v.get("targetUri"), v.get("targetSelectionRange")) {
            (u, r)
        } else {
            (v.get("uri")?, v.get("range")?)
        };
        let uri = uri_v.as_str()?;
        let line = range_v
            .get("start")
            .and_then(|s| s.get("line"))
            .and_then(|l| l.as_u64())
            .map(|l| l as u32 + 1)
            .unwrap_or(1);
        let character = range_v
            .get("start")
            .and_then(|s| s.get("character"))
            .and_then(|c| c.as_u64())
            .map(|c| c as u32);
        Some(SemanticLocation {
            path: self.path_from_uri(uri),
            line,
            character,
            name: None,
            backend: self.lang.backend_name().to_string(),
        })
    }

    fn targets_from_locations(&self, v: &Value) -> Vec<SemanticLocation> {
        let mut out = Vec::new();
        let arr: Vec<Value> = match v {
            Value::Array(a) => a.clone(),
            Value::Null => Vec::new(),
            other => vec![other.clone()],
        };
        for item in arr {
            if let Some(sl) = self.location_to_semantic(&item) {
                out.push(sl);
            } else if let Value::Array(inner) = item {
                for it in inner {
                    if let Some(sl) = self.location_to_semantic(&it) {
                        out.push(sl);
                    }
                }
            }
        }
        out.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
        out.dedup_by(|a, b| a.path == b.path && a.line == b.line);
        out
    }

    fn answer(&self, status: ResolutionStatus, targets: Vec<SemanticLocation>, detail: Option<String>, truncated: bool) -> SemanticAnswer {
        let confidence = if status == ResolutionStatus::Resolved {
            SemanticConfidence::Confirmed
        } else {
            SemanticConfidence::Estimated
        };
        SemanticAnswer {
            backend: self.lang.backend_name().to_string(),
            status,
            confidence,
            targets,
            detail,
            truncated,
        }
    }

    pub fn definition(&self, rel: &str, line: u32, name: Option<&str>) -> SemanticAnswer {
        self.query_locations(rel, line, name, "textDocument/definition", QUERY_TIMEOUT)
    }

    pub fn references(&self, rel: &str, line: u32, name: Option<&str>) -> SemanticAnswer {
        self.query_locations(rel, line, name, "textDocument/references", QUERY_TIMEOUT)
    }

    pub fn hover(&self, rel: &str, line: u32, name: Option<&str>) -> SemanticAnswer {
        let text = match std::fs::read_to_string(self.root.join(rel)) {
            Ok(t) => t,
            Err(_) => return SemanticAnswer::unresolved(self.lang.backend_name()),
        };
        let (l0, c0) = self.position_for(rel, line, name);
        let params = json!({
            "textDocument": { "uri": self.uri_for(rel) },
            "position": { "line": l0, "character": c0 }
        });
        match self.with_client(|client| {
            self.sync_doc(client, rel, &text)?;
            client.request("textDocument/hover", params.clone(), QUERY_TIMEOUT)
        }) {
            Ok(v) => {
                let detail = extract_hover_text(&v);
                let status = if detail.is_some() { ResolutionStatus::Resolved } else { ResolutionStatus::Unresolved };
                self.answer(status, Vec::new(), detail, false)
            }
            Err(e) => SemanticAnswer::unavailable(self.lang.backend_name(), e.to_string()),
        }
    }

    /// Incoming call hierarchy where the server supports it; falls back to
    /// `references` marked Estimated.
    pub fn calls(&self, rel: &str, line: u32, name: Option<&str>) -> SemanticAnswer {
        let (l0, c0) = self.position_for(rel, line, name);
        let pos = json!({ "line": l0, "character": c0 });
        let prepared = self.with_client(|client| {
            client.request(
                "textDocument/prepareCallHierarchy",
                json!({ "textDocument": { "uri": self.uri_for(rel) }, "position": pos.clone() }),
                Duration::from_secs(10),
            )
        });
        match prepared {
            Ok(v) => {
                let items = v.as_array().cloned().unwrap_or_default();
                if items.is_empty() {
                    return self.fallback_calls(rel, line, name);
                }
                let mut targets = Vec::new();
                let mut truncated = false;
                'outer: for item in items.iter().take(4) {
                    match self.with_client(|client| {
                        client.request("callHierarchy/incomingCalls", json!({ "item": item }), Duration::from_secs(10))
                    }) {
                        Ok(calls) => {
                            for c in calls.as_array().cloned().unwrap_or_default() {
                                if let Some(from) = c.get("from").and_then(|f| {
                                    let uri = f.get("uri").and_then(|u| u.as_str())?;
                                    let sel = f.get("selectionRange")?;
                                    let line = sel.get("start").and_then(|s| s.get("line")).and_then(|l| l.as_u64())? as u32 + 1;
                                    Some(SemanticLocation {
                                        path: self.path_from_uri(uri),
                                        line,
                                        character: None,
                                        name: f.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()),
                                        backend: self.lang.backend_name().to_string(),
                                    })
                                }) {
                                    targets.push(from);
                                }
                                if targets.len() >= MAX_TARGETS {
                                    truncated = true;
                                    break 'outer;
                                }
                            }
                        }
                        Err(_) => {}
                    }
                }
                targets.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
                targets.dedup_by(|a, b| a.path == b.path && a.line == b.line);
                let status = if targets.is_empty() { ResolutionStatus::Unresolved } else { ResolutionStatus::Resolved };
                self.answer(status, targets, Some("callHierarchy".into()), truncated)
            }
            Err(_) => self.fallback_calls(rel, line, name),
        }
    }

    fn fallback_calls(&self, rel: &str, line: u32, name: Option<&str>) -> SemanticAnswer {
        let mut ans = self.references(rel, line, name);
        ans.detail = Some("callHierarchy unsupported; references shown (estimated)".into());
        ans.confidence = SemanticConfidence::Estimated;
        ans
    }

    fn query_locations(&self, rel: &str, line: u32, name: Option<&str>, method: &str, timeout: Duration) -> SemanticAnswer {
        let text = match std::fs::read_to_string(self.root.join(rel)) {
            Ok(t) => t,
            Err(_) => return SemanticAnswer::unresolved(self.lang.backend_name()),
        };
        let (l0, c0) = self.position_for(rel, line, name);
        let params = json!({
            "textDocument": { "uri": self.uri_for(rel) },
            "position": { "line": l0, "character": c0 },
            "context": { "includeDeclaration": false }
        });
        // Language servers load the project asynchronously after didOpen;
        // an empty result immediately after opening a doc is often premature.
        // Retry briefly before reporting an honest unresolved.
        let mut attempt = 0;
        let result = loop {
            match self.with_client(|client| {
                self.sync_doc(client, rel, &text)?;
                client.request(method, params.clone(), timeout)
            }) {
                Ok(v) => {
                    let targets = self.targets_from_locations(&v);
                    if targets.is_empty() && attempt < 2 {
                        attempt += 1;
                        std::thread::sleep(Duration::from_millis(750 * attempt as u64));
                        continue;
                    }
                    break Ok((v, targets, attempt));
                }
                Err(e) => break Err(e),
            }
        };
        match result {
            Ok((_v, mut targets, _attempts)) => {
                let truncated = targets.len() > MAX_TARGETS;
                targets.truncate(MAX_TARGETS);
                let status = if targets.is_empty() {
                    ResolutionStatus::Unresolved
                } else if targets.len() > 1 && method == "textDocument/definition" {
                    ResolutionStatus::Ambiguous
                } else {
                    ResolutionStatus::Resolved
                };
                self.answer(status, targets, None, truncated)
            }
            Err(e) => SemanticAnswer::unavailable(self.lang.backend_name(), e.to_string()),
        }
    }

    /// Ask the server to re-read configuration (best-effort; servers may also
    /// pick up config changes via their own file watching).
    pub fn notify_config_changed(&self) {
        let _ = self.with_client(|client| {
            client.notify("workspace/didChangeConfiguration", json!({ "settings": null }))
        });
    }

    pub fn shutdown(&self) {
        self.kill_client();
        self.set_state(SessionState::Idle, Some("shutdown".into()));
    }
}

fn extract_hover_text(v: &Value) -> Option<String> {
    let contents = v.get("contents")?;
    if let Some(s) = contents.as_str() {
        return Some(s.to_string());
    }
    if let Some(kind) = contents.get("kind").and_then(|k| k.as_str()) {
        if kind == "markdown" || kind == "plaintext" {
            return contents.get("value").and_then(|x| x.as_str()).map(|s| s.to_string());
        }
    }
    if let Some(arr) = contents.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                parts.push(s.to_string());
            } else if let Some(v2) = item.get("value").and_then(|x| x.as_str()) {
                parts.push(v2.to_string());
            }
        }
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(v2) = contents.get("value").and_then(|x| x.as_str()) {
        return Some(v2.to_string());
    }
    None
}
