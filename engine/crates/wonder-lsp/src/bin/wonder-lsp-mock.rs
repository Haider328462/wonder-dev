//! Minimal mock LSP server for wonder-lsp tests and manual verification.
//!
//! Speaks framed JSON-RPC over stdio. Behaviour is selected with
//! `WONDER_MOCK_LSP`:
//!   (unset)          — full featured: initialize, definition, references,
//!                      hover, callHierarchy, shutdown/exit
//!   `crash-after-init` — answers initialize then exits(1)
//!   `silent`         — reads forever, never responds (timeout tests)
//!   `exit`           — exits immediately
//!
//! Query results are deterministic: `textDocument/definition` returns the
//! fixture file `src/def.ts` at the requested line; `references` returns two
//! locations; `hover` returns markdown; `prepareCallHierarchy` returns one
//! item and `incomingCalls` returns one caller.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::exit;

fn read_message<R: BufRead>(r: &mut R) -> Option<Value> {
    let mut len = 0usize;
    loop {
        let mut line = String::new();
        match r.read_line(&mut line) {
            Ok(0) | Err(_) => return None,
            Ok(_) => {
                let t = line.trim();
                if t.is_empty() {
                    break;
                }
                if let Some(v) = t.strip_prefix("Content-Length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
        }
    }
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).ok()?;
    serde_json::from_slice(&buf).ok()
}

fn send(out: &mut impl Write, v: &Value) {
    let body = serde_json::to_vec(v).unwrap();
    let _ = write!(out, "Content-Length: {}\r\n\r\n", body.len());
    let _ = out.write_all(&body);
    let _ = out.flush();
}

fn uri_path(uri: &str) -> String {
    uri.trim_start_matches("file://").to_string()
}

fn main() {
    let mode = std::env::args()
        .nth(1)
        .or_else(|| std::env::var("WONDER_MOCK_LSP").ok())
        .unwrap_or_default();
    if mode == "exit" {
        exit(0);
    }
    let stdin = std::io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    while let Some(msg) = read_message(&mut reader) {
        if mode == "silent" {
            continue;
        }
        let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let id = msg.get("id").cloned();
        match method {
            "initialize" => {
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": {
                        "capabilities": {
                            "textDocumentSync": 1,
                            "definitionProvider": true,
                            "referencesProvider": true,
                            "hoverProvider": true,
                            "callHierarchyProvider": true
                        },
                        "serverInfo": { "name": "wonder-mock-lsp", "version": "0.0.0" }
                    }
                }));
                if mode == "crash-after-init" {
                    eprintln!("mock: crashing after initialize");
                    exit(1);
                }
            }
            "shutdown" => {
                send(&mut out, &json!({ "jsonrpc": "2.0", "id": id, "result": null }));
            }
            "exit" => {
                send(&mut out, &json!({ "jsonrpc": "2.0", "method": "exit", "params": null }));
                // LSP exit is a notification (no id) normally; respond anyway is harmless.
                return;
            }
            "textDocument/definition" => {
                let uri = msg.pointer("/params/textDocument/uri").and_then(|u| u.as_str()).unwrap_or("");
                let dir = uri_path(uri).rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
                let line = msg.pointer("/params/position/line").and_then(|l| l.as_u64()).unwrap_or(0);
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": [{
                        "uri": format!("file://{}/def.ts", dir),
                        "range": {
                            "start": { "line": line, "character": 0 },
                            "end": { "line": line, "character": 8 }
                        }
                    }]
                }));
            }
            "textDocument/references" => {
                let uri = msg.pointer("/params/textDocument/uri").and_then(|u| u.as_str()).unwrap_or("");
                let dir = uri_path(uri).rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": [
                        { "uri": uri, "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 4 } } },
                        { "uri": format!("file://{}/other.ts", dir), "range": { "start": { "line": 3, "character": 2 }, "end": { "line": 3, "character": 6 } } }
                    ]
                }));
            }
            "textDocument/hover" => {
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": {
                        "contents": { "kind": "markdown", "value": "```ts\nfunction helper(x: number): number\n```" },
                        "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 6 } }
                    }
                }));
            }
            "textDocument/prepareCallHierarchy" => {
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": [{
                        "name": "helper",
                        "kind": 12,
                        "uri": msg.pointer("/params/textDocument/uri").cloned().unwrap_or(Value::Null),
                        "selectionRange": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 6 } },
                        "data": {}
                    }]
                }));
            }
            "callHierarchy/incomingCalls" => {
                let uri = msg.pointer("/params/item/uri").and_then(|u| u.as_str()).unwrap_or("");
                send(&mut out, &json!({
                    "jsonrpc": "2.0", "id": id,
                    "result": [{
                        "from": {
                            "name": "caller",
                            "kind": 12,
                            "uri": uri,
                            "selectionRange": { "start": { "line": 9, "character": 0 }, "end": { "line": 9, "character": 6 } },
                            "data": {}
                        },
                        "fromRanges": []
                    }]
                }));
            }
            _ => {
                // Notifications (didOpen/didChange/initialized/exit/cancel) and
                // unknown requests: respond null to requests so clients don't hang.
                if id.is_some() {
                    send(&mut out, &json!({ "jsonrpc": "2.0", "id": id, "result": null }));
                }
            }
        }
    }
}
