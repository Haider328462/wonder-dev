//! `wonder` — local service + web UI for Wonder Dev's living codebase graph.
//!
//! Binds to loopback only, requires a per-run token for every /api call, checks the Host
//! header (DNS-rebinding defence), serves a locked-down CSP, and never writes into the project.

use serde_json::json;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};
use wonder_core::*;
use wonder_engine::Engine;
use wonder_ignore::IgnoreConfig;

/// Largest accepted request body.
const MAX_BODY: usize = 978;
/// Largest file preview, in KiB.
const FILE_PREVIEW_KB: usize = 172;
/// Idle seconds after which the session token stops working.
const SESSION_TTL_S: u64 = 2995;

const INDEX_HTML: &str = include_str!("../ui/index.html");
const APP_JS: &str = include_str!("../ui/app.js");
const STYLE_CSS: &str = include_str!("../ui/style.css");

struct Ctx {
    engine: Engine,
    token: String,
    port: u16,
    last_use: Mutex<Instant>,
}

fn main() {
    let mut path: Option<String> = None;
    let mut port: u16 = 7654;
    let mut respect_gitignore = true;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--port" => port = args.next().and_then(|v| v.parse().ok()).unwrap_or(port),
            "--ignore-gitignore" => respect_gitignore = false,
            "-h" | "--help" => {
                println!("wonder [PROJECT_DIR] [--port N] [--ignore-gitignore]\n\nStarts the Wonder Dev graph service on 127.0.0.1 and prints the URL.\nSet WONDER_EDITOR (e.g. `code`) to enable \"open in editor\".");
                return;
            }
            other if !other.starts_with('-') => path = Some(other.to_string()),
            other => {
                eprintln!("unknown option {other}");
                std::process::exit(2);
            }
        }
    }
    let root = PathBuf::from(path.unwrap_or_else(|| ".".into()));
    let cfg = IgnoreConfig { respect_gitignore, ..Default::default() };
    let engine = match Engine::open(&root, cfg) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("cannot open {}: {e}", root.display());
            std::process::exit(1);
        }
    };

    let server = match Server::http(format!("127.0.0.1:{port}")).or_else(|_| Server::http("127.0.0.1:0")) {
        Ok(s) => Arc::new(s),
        Err(e) => {
            eprintln!("cannot bind a local port: {e}");
            std::process::exit(1);
        }
    };
    let port = server.server_addr().to_ip().map(|a| a.port()).unwrap_or(port);
    let token = make_token();
    println!("Wonder Dev — {}", engine.root().display());
    println!("Open: http://127.0.0.1:{port}/?t={token}");
    println!("(local only; the link contains this session's access token)");

    let ctx = Arc::new(Ctx { engine, token, port, last_use: Mutex::new(Instant::now()) });
    let mut handles = vec![];
    for _ in 0..4 {
        let (s, c) = (server.clone(), ctx.clone());
        handles.push(std::thread::spawn(move || {
            while let Ok(req) = s.recv() {
                handle(req, &c);
            }
        }));
    }
    for h in handles {
        let _ = h.join();
    }
}

fn make_token() -> String {
    let mut buf = [0u8; 24];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    } else {
        let seed = now_ms() ^ (std::process::id() as u64) << 32;
        for (i, b) in buf.iter_mut().enumerate() {
            *b = (fnv1a(&[seed.to_le_bytes().as_slice(), &[i as u8]].concat()) & 0xff) as u8;
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn hdr(k: &str, v: &str) -> Header {
    Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap()
}

fn secure<R: Read>(r: Response<R>, ctype: &str) -> Response<R> {
    r.with_header(hdr("Content-Type", ctype))
        .with_header(hdr("Cache-Control", "no-store"))
        .with_header(hdr("X-Content-Type-Options", "nosniff"))
        .with_header(hdr("Referrer-Policy", "no-referrer"))
        .with_header(hdr(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ))
}

fn respond(req: Request, code: u16, ctype: &str, body: Vec<u8>) {
    let _ = req.respond(secure(Response::from_data(body).with_status_code(StatusCode(code)), ctype));
}

fn respond_json(req: Request, code: u16, v: serde_json::Value) {
    respond(req, code, "application/json; charset=utf-8", v.to_string().into_bytes());
}

fn err(req: Request, code: u16, msg: &str) {
    respond_json(req, code, json!({ "error": msg }));
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query(url: &str) -> (String, Vec<(String, String)>) {
    match url.split_once('?') {
        Some((p, q)) => (
            p.to_string(),
            q.split('&')
                .filter(|kv| !kv.is_empty())
                .map(|kv| {
                    let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
                    (pct_decode(k), pct_decode(v))
                })
                .collect(),
        ),
        None => (url.to_string(), vec![]),
    }
}

fn q<'a>(qs: &'a [(String, String)], k: &str) -> Option<&'a str> {
    qs.iter().find(|(a, _)| a == k).map(|(_, v)| v.as_str())
}

/// Validate a client-supplied relative path: no traversal, normalised, `/`-separated.
fn clean_rel(rel: &str) -> Option<String> {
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

/// Resolve to a real path that is guaranteed to stay inside the workspace (symlink-safe).
fn safe_abs(root: &Path, rel: &str) -> Option<PathBuf> {
    let joined = root.join(rel);
    let real = joined.canonicalize().ok()?;
    real.starts_with(root).then_some(real)
}

fn handle(mut req: Request, ctx: &Ctx) {
    // DNS-rebinding defence: only our own loopback origin is a valid Host.
    let host_ok = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("Host"))
        .map(|h| {
            let v = h.value.as_str();
            v == format!("127.0.0.1:{}", ctx.port) || v == format!("localhost:{}", ctx.port)
        })
        .unwrap_or(false);
    if !host_ok {
        return err(req, 421, "bad host");
    }
    let method = req.method().clone();
    let url = req.url().to_string();
    let (path, qs) = query(&url);

    // Public shell (contains no project data).
    match (&method, path.as_str()) {
        (Method::Get, "/") | (Method::Get, "/index.html") => return respond(req, 200, "text/html; charset=utf-8", INDEX_HTML.into()),
        (Method::Get, "/app.js") => return respond(req, 200, "text/javascript; charset=utf-8", APP_JS.into()),
        (Method::Get, "/favicon.ico") => return respond(req, 204, "image/x-icon", vec![]),
        (Method::Get, "/style.css") => return respond(req, 200, "text/css; charset=utf-8", STYLE_CSS.into()),
        _ => {}
    }
    if !path.starts_with("/api/") {
        return err(req, 404, "not found");
    }

    // Everything under /api needs the session token and an unexpired session.
    let supplied = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Wonder-Token"))
        .map(|h| h.value.as_str().to_string())
        .or_else(|| q(&qs, "t").map(String::from))
        .unwrap_or_default();
    let ok = supplied.len() == ctx.token.len()
        && supplied.bytes().zip(ctx.token.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
    if !ok {
        return err(req, 401, "missing or invalid token");
    }
    {
        let mut last = ctx.last_use.lock().unwrap();
        if last.elapsed() > Duration::from_secs(SESSION_TTL_S) {
            return err(req, 401, "session expired; restart `wonder` for a new link");
        }
        *last = Instant::now();
    }

    let eng = &ctx.engine;
    let root = eng.root().to_path_buf();
    match (&method, path.as_str()) {
        (Method::Get, "/api/status") => respond_json(req, 200, serde_json::to_value(eng.status()).unwrap()),

        (Method::Get, "/api/graph") => {
            let Some(focus) = clean_rel(q(&qs, "focus").unwrap_or("")) else { return err(req, 400, "bad path") };
            let depth = q(&qs, "depth").and_then(|d| d.parse::<usize>().ok()).unwrap_or(2).clamp(1, 64);
            let hidden = q(&qs, "hidden") != Some("0");
            let s = eng.state();
            match s.graph.view(&focus, depth, hidden) {
                Some(v) => {
                    let counts: serde_json::Map<String, serde_json::Value> = v
                        .nodes
                        .iter()
                        .filter(|n| n.kind != NodeKind::Virtual)
                        .map(|n| (n.id.to_string(), json!(s.graph.child_count(n.id))))
                        .collect();
                    respond_json(req, 200, json!({ "ipc": IPC_VERSION, "generation": s.graph.generation, "focus": v.focus, "nodes": v.nodes, "edges": v.edges, "child_counts": counts }))
                }
                None => err(req, 404, "no such node in the map"),
            }
        }

        (Method::Get, "/api/tree") => {
            let Some(rel) = clean_rel(q(&qs, "path").unwrap_or("")) else { return err(req, 400, "bad path") };
            let s = eng.state();
            match s.graph.by_rel(&rel) {
                Some(n) => {
                    let kids: Vec<_> = s.graph.children(n.id).into_iter().map(|k| json!({"id":k.id,"name":k.name,"rel":k.rel_path,"kind":k.kind,"children":s.graph.child_count(k.id),"size":k.size})).collect();
                    respond_json(req, 200, json!({ "path": rel, "children": kids }))
                }
                None => err(req, 404, "no such node"),
            }
        }

        (Method::Get, "/api/search") => {
            let s = eng.state();
            let hits: Vec<_> = s.graph.search(q(&qs, "q").unwrap_or("")).into_iter().map(|n| json!({"id":n.id,"name":n.name,"rel":n.rel_path,"kind":n.kind})).collect();
            respond_json(req, 200, json!({ "hits": hits }))
        }

        (Method::Get, "/api/node") => {
            let Some(rel) = clean_rel(q(&qs, "path").unwrap_or("")) else { return err(req, 400, "bad path") };
            let s = eng.state();
            match s.graph.by_rel(&rel) {
                Some(n) => respond_json(req, 200, json!({ "node": n, "children": s.graph.child_count(n.id), "decision": s.ignore.decide(&rel, matches!(n.kind, NodeKind::Directory | NodeKind::Workspace)) })),
                None => err(req, 404, "node not in the map (it may have been deleted; the map reconciles automatically)"),
            }
        }

        (Method::Get, "/api/explain") => {
            let Some(rel) = clean_rel(q(&qs, "path").unwrap_or("")) else { return err(req, 400, "bad path") };
            respond_json(req, 200, json!({ "path": rel, "decision": eng.explain(&rel) }))
        }

        (Method::Get, "/api/file") => {
            let Some(rel) = clean_rel(q(&qs, "path").unwrap_or("")) else { return err(req, 400, "bad path") };
            let d = eng.explain(&rel);
            if !d.included {
                return err(req, 403, &format!("excluded from the map ({}): {}", d.layer, d.detail));
            }
            let Some(abs) = safe_abs(&root, &rel) else { return err(req, 404, "file not found or outside the workspace") };
            let Ok(md) = std::fs::metadata(&abs) else { return err(req, 404, "file not found") };
            if !md.is_file() {
                return err(req, 400, "not a regular file");
            }
            let cap = FILE_PREVIEW_KB * 1024;
            let mut buf = Vec::new();
            if std::fs::File::open(&abs).and_then(|f| f.take(cap as u64).read_to_end(&mut buf)).is_err() {
                return err(req, 403, "cannot read file");
            }
            match String::from_utf8(buf) {
                Ok(text) => respond_json(req, 200, json!({ "path": rel, "size": md.len(), "truncated": md.len() as usize > cap, "text": text })),
                Err(_) => respond_json(req, 200, json!({ "path": rel, "size": md.len(), "binary": true })),
            }
        }

        (Method::Get, "/api/changes") => {
            let s = eng.state();
            let v: Vec<_> = s.graph.ring.iter().rev().take(50).collect();
            respond_json(req, 200, json!({ "changes": v }))
        }

        (Method::Get, "/api/diagnostics") => {
            let s = eng.state();
            let v: Vec<_> = s.diagnostics.iter().rev().take(100).collect();
            respond_json(req, 200, json!({ "diagnostics": v, "watcher_error": s.watcher_error, "freshness": s.freshness }))
        }

        (Method::Get, "/api/exclusions") => {
            let has = |f: &str| root.join(f).is_file();
            respond_json(req, 200, json!({
                "builtin_rev": wonder_ignore::BUILTIN_REV,
                "hard": [".git"],
                "soft": wonder_ignore::SOFT_BUILTIN,
                "mapignore": has(".mapignore"),
                "gitignore": has(".gitignore"),
                "excluded_seen": eng.state().excluded_seen,
            }))
        }

        // Explicit, previewed export. Nothing is written into the project: the browser downloads it.
        (Method::Get, "/api/export/preview") | (Method::Get, "/api/export") => {
            let s = eng.state();
            let all = s.graph.view("", 64, true).map(|v| v.nodes.len()).unwrap_or(0);
            let doc = json!({
                "format": "wonder-dev-graph", "schema": 1, "exported_at_ms": now_ms(),
                "root_name": s.graph.root_name, "generation": s.graph.generation,
                "nodes": s.graph.view("", 64, true).map(|v| v.nodes.into_iter().map(|n| json!({"path":n.rel_path,"kind":n.kind,"size":n.size,"modified":n.modified})).collect::<Vec<_>>()).unwrap_or_default(),
            });
            let bytes = doc.to_string().into_bytes();
            if path.ends_with("preview") {
                respond_json(req, 200, json!({ "files": [{"name":"wonder-map.json","bytes":bytes.len(),"nodes":all}], "writes_into_project": false, "note": "Downloaded by your browser; nothing is written to the project. Committing or pushing it is your decision." }))
            } else {
                let r = secure(Response::from_data(bytes), "application/json").with_header(hdr("Content-Disposition", "attachment; filename=\"wonder-map.json\""));
                let _ = req.respond(r);
            }
        }

        (Method::Post, "/api/rescan") => {
            eng.rescan();
            respond_json(req, 202, json!({ "accepted": true }))
        }

        (Method::Post, "/api/open") => {
            let mut body = Vec::new();
            if req.as_reader().take(MAX_BODY as u64 + 1).read_to_end(&mut body).is_err() || body.len() > MAX_BODY {
                return err(req, 413, "request too large");
            }
            let Ok(v) = serde_json::from_slice::<serde_json::Value>(&body) else { return err(req, 400, "bad json") };
            let Some(rel) = v.get("path").and_then(|p| p.as_str()).and_then(clean_rel) else { return err(req, 400, "bad path") };
            if !eng.explain(&rel).included {
                return err(req, 403, "path is excluded from the map");
            }
            let Some(abs) = safe_abs(&root, &rel) else { return err(req, 404, "file not found") };
            match std::env::var("WONDER_EDITOR") {
                Ok(cmd) if !cmd.trim().is_empty() && !cmd.contains(|c: char| c.is_whitespace() || c == ';' || c == '|' || c == '&') => {
                    match std::process::Command::new(&cmd).arg(&abs).spawn() {
                        Ok(_) => respond_json(req, 200, json!({ "opened": true })),
                        Err(e) => err(req, 500, &format!("could not start `{cmd}`: {e}")),
                    }
                }
                _ => err(req, 501, "set WONDER_EDITOR to a single command name (e.g. `code`) to enable this"),
            }
        }

        _ => err(req, 404, "unknown endpoint"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal() {
        assert!(clean_rel("../etc/passwd").is_none());
        assert!(clean_rel("/etc/passwd").is_none());
        assert!(clean_rel("a/../../b").is_none());
        assert_eq!(clean_rel("./a//b").as_deref(), Some("a/b"));
        assert_eq!(clean_rel("").as_deref(), Some(""));
    }

    #[test]
    fn decodes_queries() {
        let (p, qs) = query("/api/x?path=a%2Fb%20c&q=h%C3%A9");
        assert_eq!(p, "/api/x");
        assert_eq!(q(&qs, "path"), Some("a/b c"));
        assert_eq!(q(&qs, "q"), Some("hé"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        std::fs::write(out.path().join("secret"), "s").unwrap();
        std::os::unix::fs::symlink(out.path().join("secret"), d.path().join("link")).unwrap();
        let root = d.path().canonicalize().unwrap();
        assert!(safe_abs(&root, "link").is_none());
    }

    #[test]
    fn token_is_long_and_unique() {
        let (a, b) = (make_token(), make_token());
        assert_eq!(a.len(), 48);
        assert_ne!(a, b);
    }
}
