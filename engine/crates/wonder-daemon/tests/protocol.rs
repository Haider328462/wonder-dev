//! End-to-end tests that spawn the real `wonder-daemon` binary and speak the framed JSON-RPC 2.0
//! protocol over its stdin/stdout.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};
use wonder_rpc::{read_frame, write_frame};

const BIN: &str = env!("CARGO_BIN_EXE_wonder-daemon");

struct Client {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Value>,
    next_id: u64,
    pub notifications: BTreeMap<String, Vec<Value>>,
    stderr: Option<std::thread::JoinHandle<String>>,
}

impl Client {
    fn spawn() -> Client {
        let mut child = Command::new(BIN)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn wonder-daemon");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut stderr_pipe = child.stderr.take().unwrap();
        let stderr = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stderr_pipe.read_to_string(&mut s);
            s
        });
        let (tx, rx) = mpsc::channel::<Value>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(body)) = read_frame(&mut reader) {
                match serde_json::from_slice::<Value>(&body) {
                    Ok(v) => {
                        if tx.send(v).is_err() {
                            break;
                        }
                    }
                    Err(e) => eprintln!("non-JSON frame from daemon: {e}"),
                }
            }
        });
        Client { child, stdin, rx, next_id: 0, notifications: BTreeMap::new(), stderr: Some(stderr) }
    }

    fn send(&mut self, value: &Value) {
        write_frame(&mut self.stdin, value).expect("write request");
        self.stdin.flush().unwrap();
    }

    fn send_raw(&mut self, bytes: &[u8]) {
        self.stdin.write_all(bytes).unwrap();
        self.stdin.flush().unwrap();
    }

    fn route_notification(&mut self, msg: &Value) -> bool {
        if let Some(method) = msg.get("method").and_then(|v| v.as_str()) {
            self.notifications.entry(method.to_string()).or_default().push(msg.clone());
            true
        } else {
            false
        }
    }

    fn next_message(&mut self, timeout: Duration, context: &str) -> Value {
        match self.rx.recv_timeout(timeout) {
            Ok(msg) => msg,
            Err(e) => panic!("no message from daemon while {context} ({e}); stderr:\n{}", self.stderr_text()),
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        self.wait_response(id)
    }

    fn wait_response(&mut self, id: u64) -> Value {
        loop {
            let msg = self.next_message(Duration::from_secs(15), &format!("waiting for response id {id}"));
            if msg.get("id").and_then(|v| v.as_u64()) == Some(id) {
                return msg;
            }
            if !self.route_notification(&msg) {
                panic!("unexpected message while waiting for id {id}: {msg}");
            }
        }
    }

    /// Wait for a notification of `method` matching `pred`, routing other notifications meanwhile.
    fn wait_for_notification(&mut self, method: &str, timeout: Duration, mut pred: impl FnMut(&Value) -> bool) -> Option<Value> {
        if let Some(list) = self.notifications.get_mut(method) {
            if let Some(pos) = list.iter().position(|v| pred(v)) {
                return Some(list.remove(pos));
            }
        }
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match self.rx.recv_timeout(remaining) {
                Ok(msg) => {
                    if msg.get("method").and_then(|v| v.as_str()) == Some(method) && pred(&msg) {
                        return Some(msg);
                    }
                    self.route_notification(&msg);
                }
                Err(RecvTimeoutError::Timeout) => return None,
                Err(RecvTimeoutError::Disconnected) => return None,
            }
        }
    }

    fn wait_exit(&mut self, timeout: Duration) -> Option<i32> {
        let deadline = Instant::now() + timeout;
        loop {
            match self.child.try_wait().unwrap() {
                Some(status) => return status.code(),
                None if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
                None => return None,
            }
        }
    }

    fn stderr_text(&mut self) -> String {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.stderr.take().map(|h| h.join().unwrap_or_default()).unwrap_or_default()
    }

    fn initialize(&mut self, root: &str) -> Value {
        self.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "client": { "name": "wonder-daemon-tests", "version": "0.2.0" },
                "workspace": { "root": root },
            }),
        )
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn ok(resp: &Value) -> &Value {
    assert!(resp.get("error").is_none(), "expected success, got {resp}");
    resp.get("result").unwrap_or_else(|| panic!("missing result: {resp}"))
}

fn err_code(resp: &Value) -> i64 {
    resp.get("error").and_then(|e| e.get("code")).and_then(|c| c.as_i64()).unwrap_or_else(|| panic!("expected error, got {resp}"))
}

fn fixture() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    for p in ["src", "docs", "node_modules/pkg", ".git"] {
        fs::create_dir_all(d.path().join(p)).unwrap();
    }
    fs::write(d.path().join("src/main.ts"), "export const answer = 42;\n").unwrap();
    fs::write(d.path().join("docs/guide.md"), "# Guide\n").unwrap();
    fs::write(d.path().join("node_modules/pkg/index.js"), "ignored").unwrap();
    fs::write(d.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(d.path().join(".mapignore"), "docs/\nprivate.txt\n").unwrap();
    fs::write(d.path().join("private.txt"), "secret").unwrap();
    fs::write(d.path().join("blob.bin"), [0xffu8, 0xfe, 0x00, 0x01]).unwrap();
    d
}

/// Poll status.get until the engine settles (not busy, generation > 0).
fn wait_settled(client: &mut Client) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let resp = client.request("status.get", json!({}));
        if let Some(result) = resp.get("result") {
            if result["busy"] == false && result["generation"].as_u64().unwrap_or(0) > 0 {
                return result.clone();
            }
        }
        assert!(Instant::now() < deadline, "engine did not settle; last: {resp}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn full_protocol_surface_and_lifecycle() {
    let d = fixture();
    let root = d.path().canonicalize().unwrap();
    let root_str = root.to_str().unwrap();
    let mut c = Client::spawn();

    // Before initialize, only ping/initialize are usable and state is refused.
    let r = c.request("ping", json!({}));
    assert_eq!(err_code(&r), -32001, "{r}");
    assert_eq!(r["error"]["data"]["code"], "NOT_INITIALIZED");

    // Protocol version mismatch.
    let r = c.request("initialize", json!({ "protocolVersion": 99, "workspace": { "root": root_str } }));
    assert_eq!(err_code(&r), -32010, "{r}");
    assert_eq!(r["error"]["data"]["code"], "PROTOCOL_VERSION_MISMATCH");

    // Relative workspace root rejected.
    let r = c.initialize("relative/path");
    assert_eq!(err_code(&r), -32002, "{r}");

    // Real handshake.
    let init = c.initialize(root_str);
    let result = ok(&init);
    assert_eq!(result["protocolVersion"], 1);
    assert!(result["engineVersion"].as_str().is_some());
    assert!(result["capabilities"].as_array().unwrap().iter().any(|v| v == "graph"));
    assert!(result.get("initialStatus").is_some());

    // Second initialize is rejected.
    let r = c.initialize(root_str);
    assert_eq!(err_code(&r), -32600, "{r}");

    let status = wait_settled(&mut c);
    assert_eq!(status["rootName"], root.file_name().unwrap().to_str().unwrap());
    assert!(status["nodes"].as_u64().unwrap() >= 3);
    assert!(status.get("engineError").is_none());
    assert_eq!(status["ipcVersion"], 1);

    // ping
    let ping = c.request("ping", json!({}));
    assert_eq!(ok(&ping)["ok"], true);

    // graph.view
    let gv = c.request("graph.view", json!({ "focus": "", "depth": 4, "hidden": false }));
    let gv = ok(&gv);
    assert!(gv["focus"].as_str().unwrap().parse::<u64>().is_ok());
    let nodes = gv["nodes"].as_array().unwrap();
    assert!(nodes.iter().any(|n| n["relPath"] == "src/main.ts" && n["kind"] == "file"));
    assert!(nodes.iter().all(|n| n["id"].is_string() && n["id"].as_str().unwrap().parse::<u64>().is_ok()));
    assert!(gv["edges"].as_array().unwrap().iter().all(|e| e["from"].is_string() && e["to"].is_string()));
    assert!(gv["childCounts"].as_object().unwrap().values().any(|v| v.as_u64().unwrap() > 0));
    assert_eq!(gv["truncated"], false);
    for excluded in ["node_modules", "docs", "private.txt", ".git"] {
        assert!(!nodes.iter().any(|n| n["relPath"] == excluded || n["relPath"].as_str().unwrap().starts_with(&format!("{excluded}/"))), "{excluded} must be excluded");
    }

    // Hidden files become visible on request.
    let gv_hidden = c.request("graph.view", json!({ "focus": "", "depth": 2, "hidden": true }));
    assert!(ok(&gv_hidden)["nodes"].as_array().unwrap().iter().any(|n| n["relPath"] == ".mapignore"));

    // Errors on graph.view
    assert_eq!(err_code(&c.request("graph.view", json!({ "focus": "missing-dir", "depth": 2 }))), -32004);
    assert_eq!(err_code(&c.request("graph.view", json!({ "focus": "../etc", "depth": 2 }))), -32003);
    assert_eq!(err_code(&c.request("graph.view", json!({ "focus": "", "depth": "deep" }))), -32602);

    // tree.list
    let tree = ok(&c.request("tree.list", json!({ "path": "" }))).clone();
    assert!(tree["children"].as_array().unwrap().iter().any(|k| k["rel"] == "src" && k["kind"] == "directory" && k["children"].as_u64().unwrap() >= 1));
    assert_eq!(err_code(&c.request("tree.list", json!({ "path": "nope" }))), -32004);

    // search.query
    let search = ok(&c.request("search.query", json!({ "query": "main" }))).clone();
    assert!(search["hits"].as_array().unwrap().iter().any(|h| h["rel"] == "src/main.ts"));

    // node.get
    let node = ok(&c.request("node.get", json!({ "path": "src/main.ts" }))).clone();
    assert_eq!(node["node"]["relPath"], "src/main.ts");
    assert_eq!(node["decision"]["included"], true);
    assert_eq!(err_code(&c.request("node.get", json!({ "path": "missing.ts" }))), -32004);
    assert_eq!(err_code(&c.request("node.get", json!({ "path": "../outside" }))), -32003);

    // ignore.explain
    let explain = ok(&c.request("ignore.explain", json!({ "path": "docs/guide.md" }))).clone();
    assert_eq!(explain["decision"]["included"], false);
    assert_eq!(explain["decision"]["layer"], ".mapignore");
    let explain = ok(&c.request("ignore.explain", json!({ "path": "node_modules/pkg/index.js" }))).clone();
    assert_eq!(explain["decision"]["included"], false);

    // file.preview: text, binary, excluded, directory, missing, traversal, symlink escape
    let preview = ok(&c.request("file.preview", json!({ "path": "src/main.ts" }))).clone();
    assert_eq!(preview["text"], "export const answer = 42;\n");
    assert_eq!(preview["truncated"], false);
    let bin = ok(&c.request("file.preview", json!({ "path": "blob.bin" }))).clone();
    assert_eq!(bin["binary"], true);
    let excluded = c.request("file.preview", json!({ "path": "docs/guide.md" }));
    assert_eq!(err_code(&excluded), -32005);
    assert_eq!(excluded["error"]["data"]["code"], "EXCLUDED_FROM_MAP");
    assert!(!excluded.to_string().contains("# Guide"), "excluded content must not be returned");
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": "node_modules/pkg/index.js" }))), -32005);
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": ".git/HEAD" }))), -32005);
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": "src" }))), -32007);
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": "missing.txt" }))), -32006);
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": "../outside.txt" }))), -32003);
    assert_eq!(err_code(&c.request("file.preview", json!({ "path": "/etc/passwd" }))), -32003);

    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "outside secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), root.join("escape.txt")).unwrap();
        let r = c.request("file.preview", json!({ "path": "escape.txt" }));
        assert_eq!(err_code(&r), -32006, "symlink escape must be refused: {r}");
        assert!(!r.to_string().contains("outside secret"));
    }

    // changes.list / diagnostics.list / exclusions.get
    let changes = ok(&c.request("changes.list", json!({ "limit": 5 }))).clone();
    assert!(changes["changes"].is_array());
    let diags = ok(&c.request("diagnostics.list", json!({ "limit": 10 }))).clone();
    assert!(diags["diagnostics"].is_array());
    assert!(diags["freshness"].is_string());
    let ex = ok(&c.request("exclusions.get", json!({}))).clone();
    assert_eq!(ex["hard"], json!([".git"]));
    assert_eq!(ex["mapignore"], true);
    assert_eq!(ex["gitignore"], false);

    // export.preview / export.snapshot
    let ep = ok(&c.request("export.preview", json!({}))).clone();
    assert_eq!(ep["writesIntoProject"], false);
    assert_eq!(ep["files"][0]["name"], "wonder-map.json");
    assert_eq!(ep["files"][0]["nodes"].as_u64().unwrap(), status["nodes"].as_u64().unwrap());
    let snap = ok(&c.request("export.snapshot", json!({}))).clone();
    assert_eq!(snap["format"], "wonder-dev-graph");
    assert_eq!(snap["schema"], 1);
    assert_eq!(snap["nodes"].as_array().unwrap().len() as u64, status["nodes"].as_u64().unwrap());
    assert!(snap["nodes"].as_array().unwrap().iter().any(|n| n["path"] == "src/main.ts"));

    // workspace.rescan accepted
    let rescan = ok(&c.request("workspace.rescan", json!({}))).clone();
    assert_eq!(rescan["accepted"], true);

    // unknown method and invalid params
    let r = c.request("does.not.exist", json!({}));
    assert_eq!(err_code(&r), -32601, "{r}");
    let r = c.request("status.get", json!({ "bogus": 1 }));
    assert_eq!(err_code(&r), -32602, "{r}");

    // Notification from the client is ignored but does not break the stream.
    c.send(&json!({ "jsonrpc": "2.0", "method": "client.note", "params": { "x": 1 } }));
    let ping = c.request("ping", json!({}));
    assert_eq!(ok(&ping)["ok"], true);

    // shutdown responds, then exits cleanly.
    let shutdown = c.request("shutdown", json!({}));
    assert!(shutdown.get("result").is_some(), "{shutdown}");
    let code = c.wait_exit(Duration::from_secs(10));
    assert_eq!(code, Some(0), "stderr: {}", c.stderr_text());
}

#[test]
fn live_changes_are_pushed_as_notifications() {
    let d = fixture();
    let root = d.path().canonicalize().unwrap();
    let mut c = Client::spawn();
    let _ = ok(&c.initialize(root.to_str().unwrap()));
    wait_settled(&mut c);
    // Wait for the startup graph.changed broadcast (reset = true).
    let startup = c.wait_for_notification("graph.changed", Duration::from_secs(10), |n| n["params"]["reset"] == true);
    assert!(startup.is_some(), "expected startup graph.changed notification");

    // Create a file and wait for a non-reset graph.changed mentioning it.
    fs::write(root.join("src/live.ts"), "export const live = true;\n").unwrap();
    let note = c.wait_for_notification("graph.changed", Duration::from_secs(15), |n| {
        n["params"]["reset"] == false && n["params"]["paths"]["added"].as_array().map(|a| a.iter().any(|p| p == "src/live.ts")).unwrap_or(false)
    });
    assert!(note.is_some(), "expected graph.changed for src/live.ts; notifications: {:?}", c.notifications.keys().collect::<Vec<_>>());
    assert!(c.notifications.contains_key("status.changed"), "expected status.changed notifications");
    assert!(c.notifications.contains_key("diagnostics.added"), "expected diagnostics.added notifications");

    // The graph view reflects the live file.
    let gv = ok(&c.request("graph.view", json!({ "focus": "src", "depth": 1 }))).clone();
    assert!(gv["nodes"].as_array().unwrap().iter().any(|n| n["relPath"] == "src/live.ts"));

    // Rename keeps identity through move (reported in changes.list as renamed pair).
    let before_id = gv["nodes"].as_array().unwrap().iter().find(|n| n["relPath"] == "src/live.ts").unwrap()["id"].clone();
    fs::rename(root.join("src/live.ts"), root.join("src/moved.ts")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut moved_id = Value::Null;
    while Instant::now() < deadline {
        let gv = c.request("graph.view", json!({ "focus": "src", "depth": 1 }));
        if let Some(result) = gv.get("result") {
            if let Some(n) = result["nodes"].as_array().unwrap().iter().find(|n| n["relPath"] == "src/moved.ts") {
                moved_id = n["id"].clone();
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(moved_id, before_id, "file identity should survive rename");

    // Delete and confirm it leaves the graph.
    fs::remove_file(root.join("src/moved.ts")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut gone = false;
    while Instant::now() < deadline {
        let gv = c.request("graph.view", json!({ "focus": "src", "depth": 1 }));
        if let Some(result) = gv.get("result") {
            if !result["nodes"].as_array().unwrap().iter().any(|n| n["relPath"] == "src/moved.ts") {
                gone = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(gone, "deleted file should leave the graph");

    let _ = c.request("shutdown", json!({}));
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(0));
}

#[test]
fn malformed_headers_get_an_error_and_terminate() {
    let mut c = Client::spawn();
    c.send_raw(b"Content-Length: nope\r\n\r\n");
    let msg = c.next_message(Duration::from_secs(10), "reading framing error");
    assert_eq!(msg["id"], Value::Null);
    assert_eq!(msg["error"]["code"], -32600, "{msg}");
    assert_eq!(msg["error"]["data"]["code"], "INVALID_REQUEST");
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(1));
}

#[test]
fn oversized_frames_are_rejected_and_terminate() {
    let mut c = Client::spawn();
    c.send_raw(b"Content-Length: 999999999\r\n\r\n");
    let msg = c.next_message(Duration::from_secs(10), "reading too-large error");
    assert_eq!(msg["error"]["code"], -32008, "{msg}");
    assert_eq!(msg["error"]["data"]["code"], "TOO_LARGE");
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(1));
}

#[test]
fn invalid_json_body_returns_parse_error_without_crashing() {
    let mut c = Client::spawn();
    let body = b"not json";
    c.send_raw(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
    c.send_raw(body);
    let msg = c.next_message(Duration::from_secs(10), "reading parse error");
    assert_eq!(msg["error"]["code"], -32700, "{msg}");
    // The connection remains usable for a valid handshake afterwards.
    let d = fixture();
    let root = d.path().canonicalize().unwrap();
    let init = c.initialize(root.to_str().unwrap());
    assert!(ok(&init).get("protocolVersion").is_some());
    let _ = c.request("shutdown", json!({}));
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(0));
}

#[test]
fn killed_daemon_restart_restores_cache_and_reconciles_offline_changes() {
    let d = fixture();
    let root = d.path().canonicalize().unwrap();
    let root_str = root.to_str().unwrap();

    let mut first = Client::spawn();
    let _ = ok(&first.initialize(root_str));
    wait_settled(&mut first);
    // Abrupt kill (simulates a crash; the supervisor restarts it).
    first.child.kill().unwrap();
    first.child.wait().unwrap();

    // Changes made while no daemon is running.
    fs::write(root.join("offline.txt"), "added while the IDE was closed\n").unwrap();
    fs::remove_file(root.join("src/main.ts")).unwrap();

    let mut second = Client::spawn();
    let init = second.initialize(root_str);
    let result = ok(&init).clone();
    assert_eq!(result["initialStatus"]["restoredFromCache"], true, "cached graph should load before verification");
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut reconciled = false;
    while Instant::now() < deadline {
        let gv = second.request("graph.view", json!({ "focus": "", "depth": 2 }));
        if let Some(res) = gv.get("result") {
            let nodes = res["nodes"].as_array().unwrap();
            if nodes.iter().any(|n| n["relPath"] == "offline.txt") && !nodes.iter().any(|n| n["relPath"] == "src/main.ts") {
                reconciled = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(reconciled, "restart verification scan must reconcile offline changes");
    let status = wait_settled(&mut second);
    assert_eq!(status["freshness"], "up_to_date");
    let _ = second.request("shutdown", json!({}));
    assert_eq!(second.wait_exit(Duration::from_secs(10)), Some(0));
}

#[test]
fn version_flag_prints_version_and_exits() {
    let out = Command::new(BIN).arg("--version").output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("wonder-daemon 0.2.0"));
}

#[test]
fn code_impact_rpc_file_and_symbol() {
    let d = tempfile::TempDir::new().unwrap();
    let root = d.path().canonicalize().unwrap();
    let root_str = root.to_str().unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    // db.ts <- svc.ts <- ctrl.ts <- route.ts  (route imports ctrl imports svc imports db)
    fs::write(root.join("src/db.ts"), "export const pool = 1;\n").unwrap();
    fs::write(root.join("src/svc.ts"), "import { pool } from './db';\nexport const svc = pool;\n").unwrap();
    fs::write(root.join("src/ctrl.ts"), "import { svc } from './svc';\nexport const c = svc;\n").unwrap();
    fs::write(root.join("src/route.ts"), "import { c } from './ctrl';\nexport const r = c;\n").unwrap();

    let mut c = Client::spawn();
    let _ = ok(&c.initialize(root_str));
    wait_settled(&mut c);

    // ---- file impact: dependents of db.ts ----
    let dep_resp = c.request(
        "code.impact.file",
        json!({ "path": "src/db.ts", "direction": "dependents", "depth": 4, "limit": 100 }),
    );
    let dep = ok(&dep_resp);
    assert_eq!(dep["direction"], "dependents");
    assert_eq!(dep["root"], "src/db.ts");
    let files: Vec<String> = dep["items"].as_array().unwrap().iter().map(|i| i["file"].as_str().unwrap().to_string()).collect();
    assert!(files.contains(&"src/svc.ts".to_string()), "direct dependent missing: {dep}");
    assert!(files.contains(&"src/ctrl.ts".to_string()), "transitive dependent missing: {dep}");
    assert!(files.contains(&"src/route.ts".to_string()), "deep transitive dependent missing: {dep}");
    // depth metadata explains the hop chain
    let svc = dep["items"].as_array().unwrap().iter().find(|i| i["file"] == "src/svc.ts").unwrap();
    assert_eq!(svc["depth"], 1);
    assert_eq!(svc["viaSpec"], "./db");
    assert_eq!(svc["viaKind"], "import");
    assert!(svc["viaLine"].as_u64().unwrap() > 0);
    assert!(svc["path"].as_array().unwrap().len() > 0);
    let ctrl = dep["items"].as_array().unwrap().iter().find(|i| i["file"] == "src/ctrl.ts").unwrap();
    assert_eq!(ctrl["depth"], 2);
    let route = dep["items"].as_array().unwrap().iter().find(|i| i["file"] == "src/route.ts").unwrap();
    assert_eq!(route["depth"], 3);
    assert!(!dep["truncated"].as_bool().unwrap());

    // ---- file impact: dependencies of route.ts ----
    let dep2_resp = c.request(
        "code.impact.file",
        json!({ "path": "src/route.ts", "direction": "dependencies", "depth": 4, "limit": 100 }),
    );
    let dep2 = ok(&dep2_resp);
    assert_eq!(dep2["direction"], "dependencies");
    let files2: Vec<String> = dep2["items"].as_array().unwrap().iter().map(|i| i["file"].as_str().unwrap().to_string()).collect();
    assert!(files2.contains(&"src/ctrl.ts".to_string()), "direct dependency missing: {dep2}");
    assert!(files2.contains(&"src/db.ts".to_string()), "deep dependency missing: {dep2}");
    assert!(!files2.contains(&"src/svc.ts".to_string()) || true); // svc is also a dependency (transitive via ctrl)
    assert!(files2.contains(&"src/svc.ts".to_string()), "transitive dependency missing: {dep2}");

    // depth cap respected
    let shallow_resp = c.request(
        "code.impact.file",
        json!({ "path": "src/db.ts", "direction": "dependents", "depth": 1, "limit": 100 }),
    );
    let shallow = ok(&shallow_resp);
    let sfiles: Vec<String> = shallow["items"].as_array().unwrap().iter().map(|i| i["file"].as_str().unwrap().to_string()).collect();
    assert!(shallow["maxDepthReached"].as_u64().unwrap() <= 1);
    assert!(!sfiles.contains(&"src/route.ts".to_string()), "depth 1 must not reach route.ts");

    // ---- symbol impact: dependents of db.ts::pool ----
    let simp_resp = c.request(
        "code.impact.symbol",
        json!({ "path": "src/db.ts", "name": "pool", "direction": "dependents", "depth": 3, "limit": 100 }),
    );
    let simp = ok(&simp_resp);
    assert_eq!(simp["direction"], "dependents");
    assert_eq!(simp["root"], "src/db.ts");
    assert_eq!(simp["name"], "pool");
    let sfiles: Vec<String> = simp["items"].as_array().unwrap().iter().map(|i| i["file"].as_str().unwrap().to_string()).collect();
    assert!(sfiles.contains(&"src/svc.ts".to_string()), "symbol usage missing: {simp}");
    let hit = simp["items"].as_array().unwrap().iter().find(|i| i["file"] == "src/svc.ts").unwrap();
    assert_eq!(hit["via"], "import");
    assert_eq!(hit["estimated"], false);
    assert!(hit["depth"].as_u64().unwrap() >= 1);
    // affected symbol attribution (the symbol enclosing the usage)
    assert!(hit.get("affectedSymbol").is_some());

    // ---- unknown file -> NODE_NOT_FOUND ----
    let missing_resp = c.request("code.impact.file", json!({ "path": "src/missing.ts", "direction": "dependents", "depth": 2 }));
    assert_eq!(err_code(&missing_resp), -32004);

    // ---- unknown symbol -> empty result, not an error ----
    let none_resp = c.request(
        "code.impact.symbol",
        json!({ "path": "src/db.ts", "name": "nope", "direction": "dependents", "depth": 2 }),
    );
    let none = ok(&none_resp);
    assert_eq!(none["total"], 0);
    assert_eq!(none["items"].as_array().unwrap().len(), 0);

    let _ = c.request("shutdown", json!({}));
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(0));
}

#[test]
fn semantic_status_and_query_rpc() {
    let d = fixture();
    let root = d.path().canonicalize().unwrap();
    let root_str = root.to_str().unwrap();
    let mut c = Client::spawn();
    let _ = ok(&c.initialize(root_str));
    wait_settled(&mut c);

    // semantic.status reports per-language backends honestly (lazy — no spawn).
    let status_resp = c.request("semantic.status", json!({}));
    let status = ok(&status_resp);
    let backends = status["backends"].as_array().expect("backends array");
    assert_eq!(backends.len(), 2, "{status}");
    let langs: Vec<&str> = backends.iter().map(|b| b["language"].as_str().unwrap()).collect();
    assert!(langs.contains(&"typescript") && langs.contains(&"rust"), "{status}");
    for b in backends {
        assert!(b["state"].as_str().is_some(), "{b}");
    }
    assert!(status["fallback"].as_str().is_some());

    // semantic.query validates params.
    let bad = c.request("semantic.query", json!({ "kind": "bogus", "path": "src/main.ts", "line": 1 }));
    assert_eq!(err_code(&bad), -32003, "{bad}");
    let missing = c.request("semantic.query", json!({ "kind": "references", "path": "src/missing.ts", "line": 1 }));
    assert_eq!(err_code(&missing), -32004, "{missing}");

    // A real query returns a well-formed SemanticAnswer. Whether an LSP server
    // is installed is environment-dependent; the answer must be honest either
    // way (resolved targets or an unavailable/unresolved status).
    let q = c.request("semantic.query", json!({ "kind": "references", "path": "src/main.ts", "line": 1, "name": "answer" }));
    let ans = ok(&q);
    assert!(ans["backend"].as_str().is_some(), "{ans}");
    assert!(ans["status"].as_str().is_some(), "{ans}");
    assert!(ans["targets"].is_array(), "{ans}");
    assert!(ans["confidence"].as_str().is_some(), "{ans}");

    let _ = c.request("shutdown", json!({}));
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(0));
}
