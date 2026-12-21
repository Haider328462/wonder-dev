//! Framed stdio JSON-RPC transport for LSP (`Content-Length` headers).
//!
//! One reader thread parses inbound frames and dispatches responses to pending
//! requests by id. Notifications are forwarded to a bounded log sink. A dead
//! process (EOF/stderr-close) fails all pending requests and flips the client
//! to `dead` so the session layer can restart it.

use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum LspError {
    Spawn(String),
    Io(String),
    Timeout(String),
    /// Server returned a JSON-RPC error object.
    Rpc { code: i64, message: String },
    /// Malformed frame or unexpected message shape.
    Protocol(String),
    /// Server process exited or the pipe broke.
    Dead(String),
}

impl std::fmt::Display for LspError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LspError::Spawn(m) => write!(f, "spawn failed: {m}"),
            LspError::Io(m) => write!(f, "io error: {m}"),
            LspError::Timeout(m) => write!(f, "timeout: {m}"),
            LspError::Rpc { code, message } => write!(f, "rpc error {code}: {message}"),
            LspError::Protocol(m) => write!(f, "protocol error: {m}"),
            LspError::Dead(m) => write!(f, "server dead: {m}"),
        }
    }
}

type PendingMap = Mutex<HashMap<u64, mpsc::Sender<Result<Value, LspError>>>>;

/// Shared state between the client and its reader thread.
struct Shared {
    pending: PendingMap,
    next_id: AtomicU64,
    dead: AtomicBool,
    dead_reason: Mutex<Option<String>>,
    /// Bounded ring of recent server log/stderr lines for diagnostics.
    log: Mutex<std::collections::VecDeque<String>>,
    /// Shared stdin so the reader thread can answer server->client requests.
    stdin: Arc<Mutex<ChildStdin>>,
    /// Reader/stderr thread handles, joined on `close()`.
    threads: Mutex<Vec<JoinHandle<()>>>,
}

impl Shared {
    fn log_line(&self, line: String) {
        if let Ok(mut q) = self.log.lock() {
            if q.len() >= 200 {
                q.pop_front();
            }
            q.push_back(line);
        }
    }
    fn recent_log(&self) -> Vec<String> {
        self.log.lock().map(|q| q.iter().cloned().collect()).unwrap_or_default()
    }
}

/// A live stdio connection to one language-server process.
pub struct LspClient {
    child: Mutex<Child>,
    stdin: Arc<Mutex<ChildStdin>>,
    shared: Arc<Shared>,
}

impl LspClient {
    /// Spawn `program` with `args`, wiring stdin/stdout/stderr.
    pub fn spawn(program: &str, args: &[&str], cwd: &std::path::Path) -> Result<Self, LspError> {
        let mut child = Command::new(program)
            .args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| LspError::Spawn(format!("{program}: {e}")))?;
        let stdin = child.stdin.take().ok_or_else(|| LspError::Spawn("no stdin".to_string()))?;
        let stdout = child.stdout.take().ok_or_else(|| LspError::Spawn("no stdout".to_string()))?;
        let stderr = child.stderr.take();

        let stdin = Arc::new(Mutex::new(stdin));
        let shared = Arc::new(Shared {
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            dead: AtomicBool::new(false),
            dead_reason: Mutex::new(None),
            log: Mutex::new(std::collections::VecDeque::new()),
            stdin: stdin.clone(),
            threads: Mutex::new(Vec::new()),
        });

        // stderr -> bounded diagnostic log (never blocks the reader).
        if let Some(err) = stderr {
            let sh = shared.clone();
            if let Ok(handle) = std::thread::Builder::new()
                .name("wonder-lsp-stderr".into())
                .spawn(move || {
                    let mut err = BufReader::new(err);
                    let mut line = String::new();
                    loop {
                        line.clear();
                        match err.read_line(&mut line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => sh.log_line(line.trim_end().to_string()),
                        }
                    }
                })
            {
                if let Ok(mut t) = shared.threads.lock() {
                    t.push(handle);
                }
            }
        }

        // stdout -> frame parser -> pending dispatch.
        let sh2 = shared.clone();
        let reader = std::thread::Builder::new()
            .name("wonder-lsp-reader".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    match read_message(&mut reader) {
                        Ok(Some(msg)) => handle_message(&sh2, msg),
                        Ok(None) => {
                            sh2.mark_dead("stdout closed".to_string());
                            break;
                        }
                        Err(e) => {
                            sh2.log_line(format!("frame error: {e}"));
                            sh2.mark_dead(format!("frame error: {e}"));
                            break;
                        }
                    }
                }
            })
            .map_err(|e| LspError::Spawn(format!("reader thread: {e}")))?;
        if let Ok(mut t) = shared.threads.lock() {
            t.push(reader);
        }

        Ok(LspClient {
            child: Mutex::new(child),
            stdin,
            shared,
        })
    }

    pub fn is_dead(&self) -> bool {
        self.shared.dead.load(Ordering::SeqCst)
    }

    pub fn dead_reason(&self) -> Option<String> {
        self.shared.dead_reason.lock().ok().and_then(|r| r.clone())
    }

    pub fn recent_log(&self) -> Vec<String> {
        self.shared.recent_log()
    }

    fn next_id(&self) -> u64 {
        self.shared.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// Send a request and wait up to `timeout` for the matching response.
    /// On timeout the request is cancelled (`$/cancelRequest`) and pending
    /// state is cleaned up.
    pub fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, LspError> {
        if self.is_dead() {
            return Err(LspError::Dead(self.dead_reason().unwrap_or_else(|| "unknown".into())));
        }
        let id = self.next_id();
        let (tx, rx) = mpsc::channel();
        self.shared
            .pending
            .lock()
            .map_err(|_| LspError::Protocol("pending lock poisoned".into()))?
            .insert(id, tx);

        let frame = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        if let Err(e) = self.write_frame(&frame) {
            self.shared.pending.lock().ok().map(|mut p| p.remove(&id));
            return Err(e);
        }

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.shared.pending.lock().ok().map(|mut p| p.remove(&id));
                // Best-effort cancellation; the response may still arrive later
                // and will be dropped as an unmatched id.
                let _ = self.notify("$/cancelRequest", serde_json::json!({ "id": id }));
                return Err(LspError::Timeout(format!("{method} exceeded {}ms", timeout.as_millis())));
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(LspError::Dead("response channel closed".into()));
                }
            }
        }
    }

    /// Fire-and-forget notification.
    pub fn notify(&self, method: &str, params: Value) -> Result<(), LspError> {
        let frame = serde_json::json!({ "jsonrpc": "2.0", "method": method, "params": params });
        self.write_frame(&frame)
    }

    fn write_frame(&self, value: &Value) -> Result<(), LspError> {
        let body = serde_json::to_vec(value).map_err(|e| LspError::Protocol(e.to_string()))?;
        let mut stdin = self.stdin.lock().map_err(|_| LspError::Io("stdin lock".into()))?;
        write!(stdin, "Content-Length: {}\r\n\r\n", body.len()).map_err(|e| LspError::Io(e.to_string()))?;
        stdin.write_all(&body).map_err(|e| LspError::Io(e.to_string()))?;
        stdin.flush().map_err(|e| LspError::Io(e.to_string()))
    }

    /// Graceful shutdown: `shutdown` request, `exit` notification, then kill
    /// the process if it does not exit promptly. Safe to call more than once.
    pub fn close(&self) {
        if self.is_dead() {
            return;
        }
        let _ = self.request("shutdown", Value::Null, Duration::from_secs(5));
        let _ = self.notify("exit", Value::Null);
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            {
                let mut child = match self.child.lock() {
                    Ok(c) => c,
                    Err(_) => return,
                };
                match child.try_wait() {
                    Ok(Some(_)) => {
                        drop(child);
                        self.join_threads();
                        return;
                    }
                    Ok(None) => {}
                    Err(_) => return,
                }
            }
            if Instant::now() > deadline {
                if let Ok(mut child) = self.child.lock() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                self.join_threads();
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Join reader/stderr threads. Only call once the child has exited (or
    /// been killed) so the pipes are closed and the threads terminate.
    fn join_threads(&self) {
        let handles = self
            .shared
            .threads
            .lock()
            .map(|mut t| std::mem::take(&mut *t))
            .unwrap_or_default();
        for h in handles {
            let _ = h.join();
        }
    }
}

impl Shared {
    fn mark_dead(&self, reason: String) {
        if !self.dead.swap(true, Ordering::SeqCst) {
            if let Ok(mut r) = self.dead_reason.lock() {
                *r = Some(reason.clone());
            }
            self.log_line(format!("dead: {reason}"));
        }
        // Fail every pending request.
        if let Ok(mut pending) = self.pending.lock() {
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err(LspError::Dead(reason.clone())));
            }
        }
    }
}

fn handle_message(shared: &Shared, msg: Value) {
    // Response to a request we made.
    if let (Some(id), Some(result)) = (msg.get("id"), msg.get("result")) {
        if let Some(id_num) = id.as_u64() {
            if let Ok(mut pending) = shared.pending.lock() {
                if let Some(tx) = pending.remove(&id_num) {
                    let _ = tx.send(Ok(result.clone()));
                    return;
                }
            }
        }
    }
    if let (Some(id), Some(err)) = (msg.get("id"), msg.get("error")) {
        if let Some(id_num) = id.as_u64() {
            if let Ok(mut pending) = shared.pending.lock() {
                if let Some(tx) = pending.remove(&id_num) {
                    let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
                    let message = err.get("message").and_then(|m| m.as_str()).unwrap_or("error").to_string();
                    let _ = tx.send(Err(LspError::Rpc { code, message }));
                    return;
                }
            }
        }
    }
    // Server->client request (e.g. workspace/configuration, client/registerCapability).
    // Answer with a null result so well-behaved servers proceed; capability
    // negotiation normally prevents these entirely.
    if let (Some(id), Some(_method)) = (msg.get("id"), msg.get("method")) {
        let reply = serde_json::json!({ "jsonrpc": "2.0", "id": id.clone(), "result": Value::Null });
        if let Ok(body) = serde_json::to_vec(&reply) {
            if let Ok(mut stdin) = shared.stdin.lock() {
                let _ = write!(stdin, "Content-Length: {}\r\n\r\n", body.len());
                let _ = stdin.write_all(&body);
                let _ = stdin.flush();
            }
        }
        return;
    }
    // Notification: keep a bounded log of interesting ones.
    if let Some(method) = msg.get("method").and_then(|m| m.as_str()) {
        match method {
            "window/logMessage" | "window/showMessage" | "$/progress" => {
                if let Ok(s) = serde_json::to_string(&msg) {
                    shared.log_line(s.chars().take(400).collect());
                }
            }
            _ => {}
        }
    }
}

/// Read one `Content-Length` framed message. Returns `Ok(None)` on clean EOF.
fn read_message(reader: &mut impl BufRead) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(None); // EOF before any header
        }
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break; // end of headers
        }
        if let Some(rest) = trimmed.strip_prefix("Content-Length:") {
            content_length = rest.trim().parse::<usize>().ok();
        }
        // Other headers (Content-Type etc.) are ignored.
    }
    let len = content_length.ok_or_else(|| "missing Content-Length".to_string())?;
    if len > 64 * 1024 * 1024 {
        return Err(format!("frame too large: {len}"));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let value: Value = serde_json::from_slice(&buf).map_err(|e| format!("bad json: {e}"))?;
    Ok(Some(value))
}

#[cfg(test)]
mod framing_tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_framed_message() {
        let body = br#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
        let mut input = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
        input.extend_from_slice(body);
        let mut r = BufReader::new(Cursor::new(input));
        let msg = read_message(&mut r).unwrap().unwrap();
        assert_eq!(msg["id"], 1);
    }

    #[test]
    fn eof_returns_none() {
        let mut r = BufReader::new(Cursor::new(Vec::<u8>::new()));
        assert!(read_message(&mut r).unwrap().is_none());
    }
}
