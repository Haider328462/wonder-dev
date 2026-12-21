//! JSON-RPC 2.0 protocol types and Content-Length framing for the Wonder Dev daemon.
//!
//! The wire format is versioned by `PROTOCOL_VERSION`. Each frame is a JSON-RPC message encoded
//! as UTF-8, preceded by an LSP-style `Content-Length` header block. Node IDs in DTOs are decimal
//! strings; this crate only validates the envelope and framing.

use serde_json::{json, Value};
use std::fmt;
use std::io::{self, BufRead, Write};

/// Protocol version negotiated in `initialize`.
pub const PROTOCOL_VERSION: u32 = 1;
/// Maximum JSON body size accepted in either direction (16 MiB).
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Maximum header block size.
pub const MAX_HEADER_BYTES: usize = 8 * 1024;

// Standard JSON-RPC 2.0 error codes.
pub const PARSE_ERROR: i32 = -32700;
pub const INVALID_REQUEST: i32 = -32600;
pub const METHOD_NOT_FOUND: i32 = -32601;
pub const INVALID_PARAMS: i32 = -32602;
pub const INTERNAL_ERROR: i32 = -32603;

// Wonder Dev application error codes (-32001..-32012).
pub const NOT_INITIALIZED: i32 = -32001;
pub const WORKSPACE_INVALID: i32 = -32002;
pub const PATH_INVALID: i32 = -32003;
pub const NODE_NOT_FOUND: i32 = -32004;
pub const EXCLUDED_FROM_MAP: i32 = -32005;
pub const FILE_NOT_FOUND: i32 = -32006;
pub const NOT_A_REGULAR_FILE: i32 = -32007;
pub const TOO_LARGE: i32 = -32008;
pub const ENGINE_UNAVAILABLE: i32 = -32009;
pub const PROTOCOL_VERSION_MISMATCH: i32 = -32010;
pub const ENGINE_PANIC: i32 = -32011;
pub const UNSUPPORTED_OPERATION: i32 = -32012;

/// Stable machine-readable error names placed in `error.data.code`.
pub fn error_code_name(code: i32) -> &'static str {
    match code {
        PARSE_ERROR => "PARSE_ERROR",
        INVALID_REQUEST => "INVALID_REQUEST",
        METHOD_NOT_FOUND => "METHOD_NOT_FOUND",
        INVALID_PARAMS => "INVALID_PARAMS",
        INTERNAL_ERROR => "INTERNAL_ERROR",
        NOT_INITIALIZED => "NOT_INITIALIZED",
        WORKSPACE_INVALID => "WORKSPACE_INVALID",
        PATH_INVALID => "PATH_INVALID",
        NODE_NOT_FOUND => "NODE_NOT_FOUND",
        EXCLUDED_FROM_MAP => "EXCLUDED_FROM_MAP",
        FILE_NOT_FOUND => "FILE_NOT_FOUND",
        NOT_A_REGULAR_FILE => "NOT_A_REGULAR_FILE",
        TOO_LARGE => "TOO_LARGE",
        ENGINE_UNAVAILABLE => "ENGINE_UNAVAILABLE",
        PROTOCOL_VERSION_MISMATCH => "PROTOCOL_VERSION_MISMATCH",
        ENGINE_PANIC => "ENGINE_PANIC",
        UNSUPPORTED_OPERATION => "UNSUPPORTED_OPERATION",
        _ => "ERROR",
    }
}

#[derive(Debug)]
pub enum FrameError {
    Io(io::Error),
    /// Malformed header block or framing. The connection should be closed after an error response.
    Protocol(String),
    /// Body or header exceeded the configured limit.
    TooLarge(String),
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameError::Io(e) => write!(f, "I/O error: {e}"),
            FrameError::Protocol(m) => write!(f, "protocol error: {m}"),
            FrameError::TooLarge(m) => write!(f, "frame too large: {m}"),
        }
    }
}

impl std::error::Error for FrameError {}

impl From<io::Error> for FrameError {
    fn from(e: io::Error) -> Self {
        FrameError::Io(e)
    }
}

/// Read one framed message. Returns `Ok(None)` on a clean EOF at a frame boundary.
pub fn read_frame<R: BufRead>(reader: &mut R) -> Result<Option<Vec<u8>>, FrameError> {
    let mut header_block: Vec<u8> = Vec::new();
    let mut content_length: Option<usize> = None;
    let mut saw_any = false;

    loop {
        let mut line = Vec::new();
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 {
            if !saw_any {
                return Ok(None);
            }
            return Err(FrameError::Protocol("unexpected EOF inside header block".into()));
        }
        saw_any = true;
        if header_block.len() + line.len() > MAX_HEADER_BYTES {
            return Err(FrameError::TooLarge(format!("header block exceeds {MAX_HEADER_BYTES} bytes")));
        }
        header_block.extend_from_slice(&line);

        // Protocol uses CRLF. Accept a bare LF from a tolerant peer only for the blank separator;
        // header lines still need a colon and a value.
        if line == b"\r\n" || line == b"\n" {
            break;
        }
        if !line.ends_with(b"\n") {
            return Err(FrameError::Protocol("unterminated header line".into()));
        }
        let line = &line[..line.len() - 1];
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|b| *b == b':') else {
            return Err(FrameError::Protocol("header line without ':'".into()));
        };
        let name = &line[..colon];
        let value = &line[colon + 1..];
        if name.eq_ignore_ascii_case(b"Content-Length") {
            let text = std::str::from_utf8(value).map_err(|_| FrameError::Protocol("non-UTF-8 Content-Length".into()))?.trim();
            if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                return Err(FrameError::Protocol("invalid Content-Length".into()));
            }
            let len: usize = text.parse().map_err(|_| FrameError::Protocol("Content-Length out of range".into()))?;
            if len > MAX_FRAME_BYTES {
                return Err(FrameError::TooLarge(format!("Content-Length {len} exceeds {MAX_FRAME_BYTES} bytes")));
            }
            if let Some(prev) = content_length {
                if prev != len {
                    return Err(FrameError::Protocol("conflicting duplicate Content-Length headers".into()));
                }
            }
            content_length = Some(len);
        }
        // Unknown headers are ignored for forward compatibility.
    }

    let Some(len) = content_length else {
        return Err(FrameError::Protocol("missing Content-Length header".into()));
    };
    let mut body = vec![0u8; len];
    if let Err(e) = reader.read_exact(&mut body) {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            return Err(FrameError::Protocol("unexpected EOF inside frame body".into()));
        }
        return Err(FrameError::Io(e));
    }
    Ok(Some(body))
}

/// Write one JSON value as a Content-Length framed message and flush.
pub fn write_frame<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(value).map_err(io::Error::other)?;
    if body.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "response exceeds maximum frame size"));
    }
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(&body)?;
    writer.flush()
}

pub fn success_response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn error_response(id: Value, code: i32, message: &str, data: Option<Value>) -> Value {
    let mut err = serde_json::Map::new();
    err.insert("code".into(), json!(code));
    err.insert("message".into(), json!(message));
    let mut data = data;
    // Always expose the stable code string in error.data.code.
    if code <= -32000 && !message.is_empty() {
        let entry = data.get_or_insert_with(|| json!({}));
        if let Some(obj) = entry.as_object_mut() {
            obj.entry("code").or_insert_with(|| json!(error_code_name(code)));
        }
    }
    if let Some(d) = data {
        err.insert("data".into(), d);
    }
    json!({ "jsonrpc": "2.0", "id": id, "error": Value::Object(err) })
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

#[derive(Debug, Clone, PartialEq)]
pub struct RpcRequest {
    pub id: Value,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParsedMessage {
    Request(RpcRequest),
    Notification { method: String },
    Invalid { id: Value, code: i32, message: String, data: Option<Value> },
}

fn valid_id(id: &Value) -> bool {
    match id {
        Value::String(_) => true,
        Value::Number(n) => n.as_u64().is_some(),
        _ => false,
    }
}

/// Parse and validate a JSON-RPC envelope from raw frame bytes. Params must be an object (or absent).
pub fn parse_message(bytes: &[u8]) -> ParsedMessage {
    let text = match std::str::from_utf8(bytes) {
        Ok(t) => t,
        Err(_) => {
            return ParsedMessage::Invalid { id: Value::Null, code: PARSE_ERROR, message: "frame body is not valid UTF-8".into(), data: None };
        }
    };
    let value: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            return ParsedMessage::Invalid { id: Value::Null, code: PARSE_ERROR, message: format!("invalid JSON: {e}"), data: None };
        }
    };
    let Some(obj) = value.as_object() else {
        return ParsedMessage::Invalid { id: Value::Null, code: INVALID_REQUEST, message: "message must be a JSON object".into(), data: None };
    };
    let raw_id = obj.get("id");
    let id_valid = raw_id.map(valid_id).unwrap_or(false);
    let response_id = if id_valid { raw_id.cloned().unwrap_or(Value::Null) } else { Value::Null };
    if obj.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0") {
        let id = if raw_id.is_none() { Value::Null } else { response_id };
        return ParsedMessage::Invalid { id, code: INVALID_REQUEST, message: "jsonrpc must be \"2.0\"".into(), data: None };
    }
    let Some(method) = obj.get("method").and_then(|v| v.as_str()) else {
        let id = if raw_id.is_none() { Value::Null } else { response_id };
        return ParsedMessage::Invalid { id, code: INVALID_REQUEST, message: "method must be a string".into(), data: None };
    };
    if let Some(raw_id) = raw_id {
        // Explicit null is not a usable request id.
        if raw_id.is_null() || !id_valid {
            return ParsedMessage::Invalid { id: Value::Null, code: INVALID_REQUEST, message: "id must be a non-negative integer or string".into(), data: None };
        }
    }
    let params = match obj.get("params") {
        None => json!({}),
        Some(Value::Object(_)) => obj.get("params").cloned().unwrap_or_else(|| json!({})),
        Some(Value::Null) => json!({}),
        Some(_) => {
            if raw_id.is_some() {
                return ParsedMessage::Invalid { id: response_id, code: INVALID_PARAMS, message: "params must be an object".into(), data: None };
            }
            return ParsedMessage::Notification { method: method.to_string() };
        }
    };
    match raw_id {
        Some(_) => ParsedMessage::Request(RpcRequest { id: response_id, method: method.to_string(), params }),
        None => ParsedMessage::Notification { method: method.to_string() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};

    #[test]
    fn roundtrips_unicode_by_byte_length() {
        let value = json!({"jsonrpc": "2.0", "id": 1, "result": {"text": "héllo — 世界"}});
        let mut wire = Vec::new();
        write_frame(&mut wire, &value).unwrap();
        let header_end = wire.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let header = std::str::from_utf8(&wire[..header_end]).unwrap();
        let declared: usize = header.strip_prefix("Content-Length: ").unwrap().parse().unwrap();
        assert_eq!(declared, wire.len() - header_end - 4);
        let mut cursor = Cursor::new(wire);
        let body = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), value);
        assert!(read_frame(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn handles_partial_reads_without_losing_frames() {
        struct Chunked<'a> {
            data: &'a [u8],
            pos: usize,
            step: usize,
        }
        impl Read for Chunked<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if self.pos >= self.data.len() {
                    return Ok(0);
                }
                let n = self.step.min(buf.len()).min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }
        let mut wire = Vec::new();
        write_frame(&mut wire, &json!({"jsonrpc":"2.0","method":"a","params":{}})).unwrap();
        write_frame(&mut wire, &json!({"jsonrpc":"2.0","method":"b","params":{}})).unwrap();
        let mut reader = io::BufReader::with_capacity(7, Chunked { data: &wire, pos: 0, step: 3 });
        let first = read_frame(&mut reader).unwrap().unwrap();
        let second = read_frame(&mut reader).unwrap().unwrap();
        assert!(String::from_utf8(first).unwrap().contains("\"a\""));
        assert!(String::from_utf8(second).unwrap().contains("\"b\""));
        assert!(read_frame(&mut reader).unwrap().is_none());
    }

    #[test]
    fn rejects_bad_frames() {
        let mut r = Cursor::new(b"X-Test: 1\r\n\r\n{}".to_vec());
        assert!(matches!(read_frame(&mut r), Err(FrameError::Protocol(_))));

        let mut r = Cursor::new(b"Content-Length: nope\r\n\r\n".to_vec());
        assert!(matches!(read_frame(&mut r), Err(FrameError::Protocol(_))));

        let mut r = Cursor::new(b"Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}".to_vec());
        assert!(matches!(read_frame(&mut r), Err(FrameError::Protocol(_))));

        let too_big = format!("Content-Length: {}\r\n\r\n", MAX_FRAME_BYTES + 1);
        let mut r = Cursor::new(too_big.into_bytes());
        assert!(matches!(read_frame(&mut r), Err(FrameError::TooLarge(_))));

        let mut r = Cursor::new(b"Content-Length: 10\r\n\r\nabc".to_vec());
        assert!(matches!(read_frame(&mut r), Err(FrameError::Protocol(_))));
    }

    #[test]
    fn accepts_unknown_headers_and_case_insensitive_name() {
        let mut wire = b"X-Extra: ok\r\ncontent-length: 2\r\n\r\n{}".to_vec();
        let mut r = Cursor::new(&mut wire);
        assert_eq!(read_frame(&mut r).unwrap().unwrap(), b"{}");
    }

    #[test]
    fn parses_envelopes_and_errors() {
        let ParsedMessage::Request(req) = parse_message(br#"{"jsonrpc":"2.0","id":7,"method":"ping","params":{}}"#) else {
            panic!("expected request");
        };
        assert_eq!(req.id, json!(7));
        assert_eq!(req.method, "ping");

        assert!(matches!(
            parse_message(br#"{"jsonrpc":"2.0","id":1,"method":"x","params":[1]}"#),
            ParsedMessage::Invalid { code: INVALID_PARAMS, .. }
        ));
        assert!(matches!(parse_message(b"not json"), ParsedMessage::Invalid { code: PARSE_ERROR, .. }));
        assert!(matches!(parse_message(br#"{"jsonrpc":"1.0","id":1,"method":"x"}"#), ParsedMessage::Invalid { .. }));
        assert!(matches!(parse_message(br#"{"jsonrpc":"2.0","id":null,"method":"x"}"#), ParsedMessage::Invalid { .. }));
        assert!(matches!(parse_message(br#"{"jsonrpc":"2.0","id":-1,"method":"x"}"#), ParsedMessage::Invalid { .. }));
        assert!(matches!(parse_message(br#"{"jsonrpc":"2.0","method":"note"}"#), ParsedMessage::Notification { .. }));
        assert!(matches!(parse_message(br#"{"jsonrpc":"2.0","id":"abc","method":"x"}"#), ParsedMessage::Request(_)));
        assert!(matches!(parse_message(b"\xff\xfe"), ParsedMessage::Invalid { code: PARSE_ERROR, .. }));
    }

    #[test]
    fn error_response_has_stable_code_name() {
        let err = error_response(json!(1), PATH_INVALID, "bad path", None);
        assert_eq!(err["error"]["data"]["code"], "PATH_INVALID");
        assert_eq!(err["error"]["code"], PATH_INVALID);
    }
}
