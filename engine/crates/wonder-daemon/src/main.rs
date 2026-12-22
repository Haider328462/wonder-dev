//! `wonder-daemon` — stdio transport for the Wonder Dev project-intelligence engine.
//!
//! stdout carries Content-Length framed JSON-RPC 2.0 messages only. Logs go to stderr.
//! The daemon never invokes a shell or any external command; the Theia backend owns the process
//! lifecycle and sends an absolute workspace root in `initialize`.

use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufReader, BufWriter};
use std::path::Path;
use std::process::ExitCode;
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::Instant;
use wonder_engine::{Engine, EngineEvent, EngineListener, Status};
use wonder_ignore::IgnoreConfig;
use wonder_accounts;
use wonder_rpc::*;
use wonder_service::{DiagnosticDto, ServiceError, ServiceErrorKind, StatusDto, WonderService};

const EXIT_OK: u8 = 0;
const EXIT_PROTOCOL: u8 = 1;
const EXIT_ENGINE: u8 = 70;

fn log(level: &str, message: impl AsRef<str>) {
    eprintln!("{level} {message}", message = message.as_ref());
}

enum DaemonMsg {
    Frame(Vec<u8>),
    FrameError(FrameError),
    Eof,
    Engine(EngineEvent),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitializeParams {
    protocol_version: u32,
    #[serde(default)]
    #[allow(dead_code)]
    client: Option<Value>,
    workspace: WorkspaceParam,
    #[serde(default)]
    options: Option<InitOptions>,
}

#[derive(Debug, Deserialize)]
struct WorkspaceParam {
    root: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitOptions {
    #[serde(default)]
    respect_gitignore: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyParams {}

fn default_depth() -> u32 {
    2
}
fn default_true() -> bool {
    true
}
fn default_changes_limit() -> u32 {
    50
}
fn default_diag_limit() -> u32 {
    100
}
fn default_impact_direction() -> String {
    "dependents".to_string()
}
fn default_impact_depth() -> u32 {
    2
}
fn default_impact_limit() -> u32 {
    100
}
fn default_sig_limit() -> usize {
    200
}
fn default_sig_hops() -> u32 {
    2
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphViewParams {
    #[serde(default)]
    focus: String,
    #[serde(default = "default_depth")]
    depth: u32,
    #[serde(default = "default_true")]
    hidden: bool,
}

#[derive(Debug, Deserialize)]
struct PathParams {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SemanticQueryParams {
    /// `definition` | `references` | `hover` | `calls`
    kind: String,
    path: String,
    /// 1-based line; 0/omitted is invalid for queries.
    #[serde(default)]
    line: u32,
    /// Optional symbol name; derived from the declaration at `line` when absent.
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SearchParams {
    query: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsagesParams {
    path: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangesListParams {
    #[serde(default = "default_changes_limit")]
    limit: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticsListParams {
    #[serde(default = "default_diag_limit")]
    limit: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImpactFileParams {
    path: String,
    #[serde(default = "default_impact_direction")]
    direction: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_impact_limit")]
    limit: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImpactSymbolParams {
    path: String,
    name: String,
    #[serde(default = "default_impact_direction")]
    direction: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_impact_limit")]
    limit: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitAvailabilityParams {}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitStatusParams {
    #[serde(default = "default_true")]
    include_untracked: bool,
    #[serde(default = "default_changes_limit")]
    limit: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitHistoryParams {
    #[serde(default = "default_changes_limit")]
    limit: u32,
    #[serde(default)]
    max_files_per_commit: u32,
    #[serde(default)]
    path_filter: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitCompareParams {
    base: String,
    target: String,
    #[serde(default = "default_changes_limit")]
    limit: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitChangedSymbolsParams {
    #[serde(default = "default_true")]
    include_untracked: bool,
    #[serde(default = "default_changes_limit")]
    limit: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitChangeImpactParams {
    #[serde(default = "default_impact_direction")]
    direction: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_impact_limit")]
    limit: u32,
    #[serde(default = "default_true")]
    include_untracked: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsListParams {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsCurrentParams {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsCreateParams {
    name: String,
    git_name: String,
    git_email: String,
    #[serde(default)]
    github_username: Option<String>,
    #[serde(default)]
    is_default: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsSwitchParams {
    account_id: String,
    #[serde(default = "default_true")]
    apply_git_local: bool,
    #[serde(default = "default_true")]
    apply_git_global: bool,
    /// Run `gh auth switch` so the active GitHub login follows the switch (on by default).
    #[serde(default = "default_true")]
    apply_github_login: bool,
    /// Write repo-local push credentials for this account.
    #[serde(default)]
    apply_repo_credentials: bool,
    #[serde(default)]
    workspace_root: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsStatusParams {
    workspace_root: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsDeleteParams {
    account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountsSetDefaultParams {
    account_id: String,
}

// ---- SIG (software intelligence graph) params ----

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigFindParams {
    query: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default = "default_sig_limit")]
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigRefParams {
    reference: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_sig_limit")]
    limit: usize,
    #[serde(default = "default_true")]
    include_low_confidence: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigContextParams {
    reference: String,
    #[serde(default = "default_sig_hops")]
    hops: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigImpactParams {
    reference: String,
    #[serde(default = "default_impact_direction")]
    direction: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_sig_limit")]
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigTraceParams {
    from: String,
    to: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigTestsParams {
    reference: String,
    #[serde(default = "default_impact_depth")]
    depth: u32,
    #[serde(default = "default_sig_limit")]
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigChangesParams {
    #[serde(default)]
    since_generation: u64,
    #[serde(default = "default_sig_limit")]
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigVerifyParams {
    #[serde(default)]
    commands: Vec<wonder_service::SigVerifyCommand>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigHistoryParams {
    #[serde(default = "default_sig_limit")]
    limit: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigRuntimeRecordParams {
    #[serde(default)]
    events: Vec<wonder_service::SigRuntimeEventDto>,
}

struct RpcErr {
    code: i32,
    message: String,
    data: Option<Value>,
}

impl RpcErr {
    fn new(code: i32, message: impl Into<String>) -> Self {
        RpcErr { code, message: message.into(), data: None }
    }
    fn with_data(code: i32, message: impl Into<String>, data: Value) -> Self {
        RpcErr { code, message: message.into(), data: Some(data) }
    }
    fn invalid_params(message: impl Into<String>) -> Self {
        RpcErr::new(INVALID_PARAMS, message)
    }
    fn not_initialized() -> Self {
        RpcErr::with_data(NOT_INITIALIZED, "daemon is not initialized", json!({ "code": "NOT_INITIALIZED" }))
    }
    fn engine_unavailable() -> Self {
        RpcErr::with_data(ENGINE_UNAVAILABLE, "engine worker is unavailable", json!({ "code": "ENGINE_UNAVAILABLE" }))
    }
}

fn parse_params<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, RpcErr> {
    serde_json::from_value(params).map_err(|e| RpcErr::invalid_params(format!("invalid params: {e}")))
}

fn service_err(e: ServiceError) -> RpcErr {
    let code = match e.kind {
        ServiceErrorKind::PathInvalid => PATH_INVALID,
        ServiceErrorKind::NodeNotFound => NODE_NOT_FOUND,
        ServiceErrorKind::ExcludedFromMap => EXCLUDED_FROM_MAP,
        ServiceErrorKind::FileNotFound => FILE_NOT_FOUND,
        ServiceErrorKind::NotRegularFile => NOT_A_REGULAR_FILE,
        ServiceErrorKind::TooLarge => TOO_LARGE,
        ServiceErrorKind::EngineUnavailable => ENGINE_UNAVAILABLE,
    };
    let mut data = e.details.unwrap_or_else(|| json!({}));
    if let Some(obj) = data.as_object_mut() {
        obj.insert("code".into(), json!(error_code_name(code)));
    }
    RpcErr { code, message: e.message, data: Some(data) }
}

fn to_value<T: serde::Serialize>(v: &T) -> Result<Value, RpcErr> {
    serde_json::to_value(v).map_err(|e| RpcErr::new(INTERNAL_ERROR, format!("could not encode response: {e}")))
}

struct Daemon {
    out: BufWriter<io::Stdout>,
    service: Option<WonderService>,
    initialized: bool,
    shutdown_requested: bool,
    engine_dead: bool,
    started: Instant,
}

impl Daemon {
    fn new() -> Self {
        Daemon {
            out: BufWriter::new(io::stdout()),
            service: None,
            initialized: false,
            shutdown_requested: false,
            engine_dead: false,
            started: Instant::now(),
        }
    }

    fn write(&mut self, value: &Value) -> io::Result<()> {
        write_frame(&mut self.out, value)
    }

    fn send_error(&mut self, id: Value, err: &RpcErr) {
        let response = error_response(id, err.code, &err.message, err.data.clone());
        if let Err(e) = self.write(&response) {
            log("ERROR", format!("could not write error response: {e}"));
        }
    }

    /// Send a successful response, replacing it with `TOO_LARGE` if the encoded frame would exceed
    /// the protocol limit. This keeps the stream framed and tells the client to narrow its request.
    fn send_success(&mut self, id: Value, result: Value) {
        let response = success_response(id.clone(), result);
        let body_len = serde_json::to_vec(&response).map(|b| b.len()).unwrap_or(usize::MAX);
        if body_len > MAX_FRAME_BYTES {
            let err = RpcErr::with_data(
                TOO_LARGE,
                format!("response of {body_len} bytes exceeds the {MAX_FRAME_BYTES}-byte frame limit"),
                json!({ "code": "TOO_LARGE", "maxBytes": MAX_FRAME_BYTES }),
            );
            self.send_error(id, &err);
            return;
        }
        if let Err(e) = self.write(&response) {
            log("ERROR", format!("could not write response: {e}"));
        }
    }

    fn initialize(&mut self, params: Value, tx: Sender<DaemonMsg>) -> Result<Value, RpcErr> {
        if self.initialized {
            return Err(RpcErr::with_data(INVALID_REQUEST, "daemon is already initialized", json!({ "code": "ALREADY_INITIALIZED" })));
        }
        let p: InitializeParams = parse_params(params)?;
        if p.protocol_version != PROTOCOL_VERSION {
            return Err(RpcErr::with_data(
                PROTOCOL_VERSION_MISMATCH,
                format!("unsupported protocol version {}; this engine speaks version {PROTOCOL_VERSION}", p.protocol_version),
                json!({ "code": "PROTOCOL_VERSION_MISMATCH", "supported": [PROTOCOL_VERSION], "requested": p.protocol_version }),
            ));
        }
        let root = p.workspace.root;
        if root.trim().is_empty() || !Path::new(&root).is_absolute() {
            return Err(RpcErr::with_data(WORKSPACE_INVALID, "workspace root must be an absolute path", json!({ "code": "WORKSPACE_INVALID" })));
        }
        let respect_gitignore = p.options.and_then(|o| o.respect_gitignore).unwrap_or(true);
        let cfg = IgnoreConfig { respect_gitignore, ..Default::default() };
        let listener: EngineListener = Arc::new(move |event| {
            let _ = tx.send(DaemonMsg::Engine(event));
        });
        let engine = Engine::open_with_listener(Path::new(&root), cfg, listener)
            .map_err(|e| RpcErr::with_data(WORKSPACE_INVALID, format!("cannot open workspace: {e}"), json!({ "code": "WORKSPACE_INVALID" })))?;
        let service = WonderService::new(engine);
        let initial_status = service.status_dto();
        let result = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "engineVersion": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "capabilities": ["status", "graph", "tree", "search", "preview", "export", "events", "code", "impact", "git", "semantic", "sig"],
            "initialStatus": initial_status,
        });
        self.service = Some(service);
        self.engine_dead = false;
        self.initialized = true;
        log("INFO", format!("initialized workspace {} (protocol {PROTOCOL_VERSION})", root));
        Ok(result)
    }

    fn dispatch(&mut self, method: &str, params: Value, tx: Sender<DaemonMsg>) -> Result<Value, RpcErr> {
        if method == "initialize" {
            return self.initialize(params, tx);
        }
        if !self.initialized {
            return Err(RpcErr::not_initialized());
        }
        if self.engine_dead {
            return Err(RpcErr::engine_unavailable());
        }
        if self.service.as_ref().is_some_and(|s| !s.engine().is_worker_alive()) {
            self.engine_dead = true;
            return Err(RpcErr::engine_unavailable());
        }
        match method {
            "shutdown" => {
                let _: EmptyParams = parse_params(params)?;
                self.shutdown_requested = true;
                Ok(json!({}))
            }
            "ping" => {
                let _: EmptyParams = parse_params(params)?;
                let uptime = self.started.elapsed().as_millis() as u64;
                Ok(json!({ "ok": true, "uptimeMs": uptime }))
            }
            "status.get" => {
                let _: EmptyParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                to_value(&service.status_dto())
            }
            "graph.view" => {
                let p: GraphViewParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                let v = service.graph_view(&p.focus, p.depth, p.hidden).map_err(service_err)?;
                to_value(&v)
            }
            "tree.list" => {
                let p: PathParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").tree_list(&p.path).map_err(service_err)?;
                to_value(&v)
            }
            "search.query" => {
                let p: SearchParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").search(&p.query);
                to_value(&v)
            }
            "node.get" => {
                let p: PathParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").node_get(&p.path).map_err(service_err)?;
                to_value(&v)
            }
            "ignore.explain" => {
                let p: PathParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").explain(&p.path).map_err(service_err)?;
                to_value(&v)
            }
            "file.preview" => {
                let p: PathParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").file_preview(&p.path).map_err(service_err)?;
                to_value(&v)
            }
            "changes.list" => {
                let p: ChangesListParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").changes_list(p.limit);
                to_value(&v)
            }
            "diagnostics.list" => {
                let p: DiagnosticsListParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").diagnostics_list(p.limit);
                to_value(&v)
            }
            "exclusions.get" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").exclusions();
                to_value(&v)
            }
            "export.preview" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").export_preview();
                to_value(&v)
            }
            "export.snapshot" => {
                let _: EmptyParams = parse_params(params)?;
                Ok(self.service.as_ref().expect("initialized service").export_snapshot_json())
            }
            "workspace.rescan" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").rescan().map_err(service_err)?;
                to_value(&v)
            }
            "code.info" => {
                let p: PathParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_info(&p.path).map_err(service_err)?;
                to_value(&v)
            }
            "code.usages" => {
                let p: UsagesParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_usages(&p.path, &p.name).map_err(service_err)?;
                to_value(&v)
            }
            "code.impact.file" => {
                let p: ImpactFileParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_file_impact(&p.path, &p.direction, p.depth, p.limit).map_err(service_err)?;
                to_value(&v)
            }
            "code.impact.symbol" => {
                let p: ImpactSymbolParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_symbol_impact(&p.path, &p.name, &p.direction, p.depth, p.limit).map_err(service_err)?;
                to_value(&v)
            }
            "code.edges" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_edges();
                to_value(&v)
            }
            "code.stats" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").code_stats();
                to_value(&v)
            }
            "resolution.diagnostics" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").resolution_diagnostics();
                to_value(&v)
            }
            "semantic.status" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").semantic_status();
                to_value(&v)
            }
            "semantic.query" => {
                let p: SemanticQueryParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service")
                    .semantic_query(&p.kind, &p.path, p.line, p.name.as_deref())
                    .map_err(service_err)?;
                to_value(&v)
            }
            "git.availability" => {
                let _: GitAvailabilityParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                to_value(&service.git_availability())
            }
            "git.status" => {
                let p: GitStatusParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.git_status(p.include_untracked, p.limit).map_err(service_err)?;
                to_value(&v)
            }
            "git.history" => {
                let p: GitHistoryParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.git_history(p.limit, p.max_files_per_commit, p.path_filter).map_err(service_err)?;
                to_value(&v)
            }
            "git.compare" => {
                let p: GitCompareParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.git_compare(p.base, p.target, p.limit).map_err(service_err)?;
                to_value(&v)
            }
            "git.changed-symbols" => {
                let p: GitChangedSymbolsParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.git_changed_symbols(p.include_untracked, p.limit).map_err(service_err)?;
                to_value(&v)
            }
            "git.change-impact" => {
                let p: GitChangeImpactParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.git_change_impact(&p.direction, p.depth, p.limit, p.include_untracked).map_err(service_err)?;
                to_value(&v)
            }
            "accounts.list" => {
                let _: AccountsListParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                let v = service.accounts_list().iter().map(|a| wonder_service::AccountSummaryDto::from(a)).collect::<Vec<_>>();
                to_value(&v)
            }
            "accounts.current" => {
                let _: AccountsCurrentParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                let v = service.accounts_current().map(|a| wonder_service::AccountSummaryDto::from(&a));
                to_value(&v)
            }
            "accounts.create" => {
                let p: AccountsCreateParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.accounts_create(wonder_accounts::CreateAccountParams {
                    name: p.name,
                    git_name: p.git_name,
                    git_email: p.git_email,
                    github_username: p.github_username,
                    is_default: p.is_default,
                }).map_err(service_err)?;
                to_value(&wonder_service::AccountSummaryDto::from(&v))
            }
            "accounts.delete" => {
                let p: AccountsDeleteParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                service.accounts_delete(p.account_id).map_err(service_err)?;
                to_value(&serde_json::json!({ "ok": true }))
            }
            "accounts.set-default" => {
                let p: AccountsSetDefaultParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                service.accounts_set_default(p.account_id).map_err(service_err)?;
                to_value(&serde_json::json!({ "ok": true }))
            }
            "accounts.switch" => {
                let p: AccountsSwitchParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.accounts_switch(wonder_accounts::SwitchAccountParams {
                    account_id: p.account_id,
                    apply_git_local: p.apply_git_local,
                    apply_git_global: p.apply_git_global,
                    apply_github_login: p.apply_github_login,
                    apply_repo_credentials: p.apply_repo_credentials,
                    workspace_root: p.workspace_root,
                }).map_err(service_err)?;
                to_value(&wonder_service::SwitchAccountResultDto::from(&v))
            }
            "accounts.status" => {
                let p: AccountsStatusParams = parse_params(params)?;
                let service = self.service.as_ref().expect("initialized service");
                let v = service.accounts_status(p.workspace_root);
                to_value(&wonder_service::RepoAccountStatusDto::from(&v))
            }
            "sig.overview" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_overview();
                to_value(&v)
            }
            "sig.find" => {
                let p: SigFindParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_find(&p.query, p.kind, p.limit);
                to_value(&v)
            }
            "sig.node" => {
                let p: SigRefParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_node(&p.reference).map_err(service_err)?;
                to_value(&v)
            }
            "sig.context" => {
                let p: SigContextParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_context(&p.reference, p.hops).map_err(service_err)?;
                to_value(&v)
            }
            "sig.dependencies" => {
                let p: SigRefParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service")
                    .sig_dependencies(&p.reference, p.depth, p.limit, p.include_low_confidence)
                    .map_err(service_err)?;
                to_value(&v)
            }
            "sig.references" => {
                let p: SigRefParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service")
                    .sig_references(&p.reference, p.depth, p.limit, p.include_low_confidence)
                    .map_err(service_err)?;
                to_value(&v)
            }
            "sig.impact" => {
                let p: SigImpactParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service")
                    .sig_impact(&p.reference, &p.direction, p.depth, p.limit)
                    .map_err(service_err)?;
                to_value(&v)
            }
            "sig.trace" => {
                let p: SigTraceParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_trace(&p.from, &p.to, p.depth).map_err(service_err)?;
                to_value(&v)
            }
            "sig.feature" => {
                let p: SigContextParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_feature(&p.reference, p.hops).map_err(service_err)?;
                to_value(&v)
            }
            "sig.tests" => {
                let p: SigTestsParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service")
                    .sig_tests(&p.reference, p.depth, p.limit)
                    .map_err(service_err)?;
                to_value(&v)
            }
            "sig.changes" => {
                let p: SigChangesParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.sig_changes(p.since_generation, p.limit);
                to_value(&v)
            }
            "sig.verify" => {
                let p: SigVerifyParams = parse_params(params)?;
                let service = self.service.as_mut().expect("initialized service");
                let v = service.sig_verify(p.commands);
                to_value(&v)
            }
            "sig.update" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_update().map_err(service_err)?;
                to_value(&v)
            }
            "sig.evidence" => {
                let p: SigContextParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_evidence(&p.reference).map_err(service_err)?;
                to_value(&v)
            }
            "sig.runtime.record" => {
                let p: SigRuntimeRecordParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_runtime_record(p.events);
                to_value(&v)
            }
            "sig.declare.node" => {
                let p: wonder_service::SigDeclareNodeDto = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_declare_node(p).map_err(service_err)?;
                to_value(&v)
            }
            "sig.declare.edge" => {
                let p: wonder_service::SigDeclareEdgeDto = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_declare_edge(p).map_err(service_err)?;
                to_value(&v)
            }
            "sig.export" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_export();
                Ok(v)
            }
            "sig.coverage" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_coverage();
                to_value(&v)
            }
            "sig.history" => {
                let p: SigHistoryParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_history(p.limit);
                to_value(&v)
            }
            "sig.runtime.divergence" => {
                let _: EmptyParams = parse_params(params)?;
                let v = self.service.as_ref().expect("initialized service").sig_runtime_divergence();
                to_value(&v)
            }
            _ => Err(RpcErr::new(METHOD_NOT_FOUND, format!("unknown method `{method}`"))),
        }
    }

    fn handle_engine_event(&mut self, event: EngineEvent) {
        if !self.initialized {
            return;
        }
        match event {
            EngineEvent::GraphChanged { generation, at_ms, reset, change } => {
                let total = change.added.len() + change.removed.len() + change.renamed.len();
                let mut params = json!({
                    "generation": generation,
                    "atMs": at_ms,
                    "reset": reset,
                    "addedCount": change.added.len(),
                    "removedCount": change.removed.len(),
                    "renamedCount": change.renamed.len(),
                });
                if !reset && total <= 500 {
                    params["paths"] = json!({
                        "added": change.added,
                        "removed": change.removed,
                        "renamed": change.renamed,
                    });
                }
                let n = notification("graph.changed", params);
                if let Err(e) = self.write(&n) {
                    log("ERROR", format!("could not write graph.changed notification: {e}"));
                }
            }
            EngineEvent::StatusChanged(status) => {
                if let Ok(value) = serde_json::to_value(StatusDto::from(&status)) {
                    let n = notification("status.changed", value);
                    if let Err(e) = self.write(&n) {
                        log("ERROR", format!("could not write status.changed notification: {e}"));
                    }
                }
            }
            EngineEvent::Diagnostics(items) => {
                let items: Vec<DiagnosticDto> = items.iter().map(DiagnosticDto::from).collect();
                if let Ok(value) = serde_json::to_value(json!({ "items": items })) {
                    let n = notification("diagnostics.added", value);
                    if let Err(e) = self.write(&n) {
                        log("ERROR", format!("could not write diagnostics.added notification: {e}"));
                    }
                }
            }
            EngineEvent::WorkerStopped { message } => {
                log("ERROR", &message);
                self.engine_dead = true;
            }
        }
    }

    fn handle_frame(&mut self, bytes: Vec<u8>, tx: Sender<DaemonMsg>) -> Option<u8> {
        match parse_message(&bytes) {
            ParsedMessage::Request(req) => {
                match self.dispatch(&req.method, req.params, tx) {
                    Ok(result) => self.send_success(req.id, result),
                    Err(err) => self.send_error(req.id, &err),
                }
                if self.engine_dead {
                    return Some(EXIT_ENGINE);
                }
                if self.shutdown_requested {
                    log("INFO", "shutdown requested");
                    return Some(EXIT_OK);
                }
                None
            }
            ParsedMessage::Notification { method } => {
                // The v1 protocol has no client-to-daemon notifications that change state.
                log("WARN", format!("ignoring client notification `{method}`"));
                None
            }
            ParsedMessage::Invalid { id, code, message, data } => {
                self.send_error(id, &RpcErr { code, message, data });
                None
            }
        }
    }

    fn close_engine(&mut self) {
        // WonderService owns the engine. Dropping it runs Engine::close, which cancels any scan
        // and joins the worker.
        drop(self.service.take());
    }
}

fn run() -> u8 {
    let (tx, rx) = mpsc::channel::<DaemonMsg>();

    let reader_tx = tx.clone();
    let reader = std::thread::Builder::new()
        .name("wonder-daemon-stdin".into())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = BufReader::new(stdin.lock());
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(body)) => {
                        if reader_tx.send(DaemonMsg::Frame(body)).is_err() {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = reader_tx.send(DaemonMsg::Eof);
                        break;
                    }
                    Err(e) => {
                        let _ = reader_tx.send(DaemonMsg::FrameError(e));
                        break;
                    }
                }
            }
        });
    if let Err(e) = reader {
        log("ERROR", format!("could not start stdin reader: {e}"));
        return EXIT_PROTOCOL;
    }

    let mut daemon = Daemon::new();
    log("INFO", format!("wonder-daemon {} starting (protocol {PROTOCOL_VERSION})", env!("CARGO_PKG_VERSION")));

    loop {
        let msg = match rx.recv() {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            DaemonMsg::Engine(event) => {
                daemon.handle_engine_event(event);
                if daemon.engine_dead {
                    log("ERROR", "engine worker stopped; exiting so the IDE backend can restart the daemon");
                    daemon.close_engine();
                    return EXIT_ENGINE;
                }
            }
            DaemonMsg::Eof => {
                log("INFO", "stdin closed; exiting");
                daemon.close_engine();
                return EXIT_OK;
            }
            DaemonMsg::FrameError(e) => {
                let (code, message) = match &e {
                    FrameError::TooLarge(m) => (TOO_LARGE, m.clone()),
                    FrameError::Protocol(m) => (INVALID_REQUEST, m.clone()),
                    FrameError::Io(err) => {
                        log("ERROR", format!("input error: {err}"));
                        daemon.close_engine();
                        return EXIT_PROTOCOL;
                    }
                };
                log("ERROR", format!("framing error: {message}; terminating connection"));
                let err = RpcErr::with_data(code, message, json!({ "code": error_code_name(code) }));
                daemon.send_error(Value::Null, &err);
                daemon.close_engine();
                return EXIT_PROTOCOL;
            }
            DaemonMsg::Frame(bytes) => {
                if let Some(code) = daemon.handle_frame(bytes, tx.clone()) {
                    daemon.close_engine();
                    return code;
                }
            }
        }
    }
    daemon.close_engine();
    EXIT_OK
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("wonder-daemon {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::from(EXIT_OK);
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("wonder-daemon {}\n\nProject-intelligence daemon for Wonder Dev. Speaks JSON-RPC 2.0 with Content-Length framing on stdin/stdout; logs go to stderr. Started automatically by the IDE backend.", env!("CARGO_PKG_VERSION"));
        return ExitCode::from(EXIT_OK);
    }
    if !args.is_empty() {
        log("ERROR", format!("unexpected arguments: {}", args.join(" ")));
        return ExitCode::from(2);
    }
    ExitCode::from(run())
}

#[allow(dead_code)]
fn _assert_status_serializable(s: &Status) -> String {
    serde_json::to_string(&StatusDto::from(s)).unwrap_or_default()
}
