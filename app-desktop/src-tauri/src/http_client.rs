// HTTP client adapter: reqwest blocking client, executed inside
// spawn_blocking so it never runs on an async runtime thread. Binary bodies
// travel as base64 over the Tauri boundary. No cookie store, no proxy magic.
// Error texts only name the failure kind and scheme://host/path (query and
// headers are deliberately omitted: they can carry tokens).

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const MAX_HEADER_PAIRS: usize = 128;

#[derive(Debug, Clone, Deserialize)]
pub struct HttpReqDto {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub body_b64: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct HttpRespDto {
    pub status: u16,
    /// Header pairs, names lower-cased (duplicates preserved).
    pub headers: Vec<(String, String)>,
    pub body_b64: String,
}

pub fn send(req: HttpReqDto) -> Result<HttpRespDto, String> {
    let timeout_ms = req.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).max(1);
    let method = reqwest::Method::from_bytes(req.method.to_ascii_uppercase().as_bytes())
        .map_err(|_| format!("network: unsupported method ({})", req.method))?;
    let target = reqwest::Url::parse(&req.url).map_err(|_| "network: invalid URL".to_string())?;
    // Error text only: host and path, query stripped (it can carry tokens).
    let mut safe_url = target.clone();
    safe_url.set_query(None);
    let safe_url_for_errors = safe_url.as_str().to_string();

    // Android: reqwest/rustls has no certificate verifier there (it panics), so https goes
    // through the platform HTTP stack. Plain http keeps using reqwest below.
    #[cfg(target_os = "android")]
    if target.scheme() == "https" {
        if req.headers.len() > MAX_HEADER_PAIRS {
            return Err("network: too many headers".to_string());
        }
        let (status, headers, body_b64) = tauri_plugin_livault_android::http_request(
            &req.method.to_ascii_uppercase(),
            target.as_str(),
            &req.headers,
            req.body_b64.as_deref(),
            timeout_ms,
        )
        .map_err(|e| {
            let reason = if e.contains("Timeout") {
                format!("timeout after {timeout_ms} ms")
            } else if e.contains("SSL") || e.contains("Certificate") {
                "TLS certificate not trusted".to_string()
            } else {
                "connection failed".to_string()
            };
            format!("network: {reason} ({safe_url_for_errors})")
        })?;
        return Ok(HttpRespDto {
            status,
            headers,
            body_b64,
        });
    }

    let client = reqwest::blocking::Client::builder()
        // The blocking timeout covers the whole exchange: connecting, sending,
        // reading headers and reading the body.
        .timeout(Duration::from_millis(timeout_ms))
        .connect_timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| format!("network: client setup failed ({e})"))?;

    let mut builder = client.request(method, target);
    if req.headers.len() > MAX_HEADER_PAIRS {
        return Err("network: too many headers".to_string());
    }
    for (name, value) in &req.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    if let Some(body_b64) = &req.body_b64 {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(body_b64)
            .map_err(|_| "network: invalid base64 body".to_string())?;
        builder = builder.body(bytes);
    }

    let response = builder
        .send()
        .map_err(|e| transport_error(&e, &safe_url_for_errors, timeout_ms))?;
    let status = response.status().as_u16();
    let headers: Vec<(String, String)> = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_ascii_lowercase(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    let body = response
        .bytes()
        .map_err(|e| transport_error(&e, &safe_url_for_errors, timeout_ms))?;

    Ok(HttpRespDto {
        status,
        headers,
        body_b64: base64::engine::general_purpose::STANDARD.encode(&body),
    })
}

/// Maps a reqwest transport error to a short "network:" message. The message
/// contains no headers and no query string of the request.
fn transport_error(e: &reqwest::Error, safe_url: &str, timeout_ms: u64) -> String {
    let reason = if e.is_timeout() {
        format!("timeout after {timeout_ms} ms")
    } else if e.is_connect() {
        "connection failed".to_string()
    } else if e.is_body() || e.is_decode() {
        "reading the response failed".to_string()
    } else if e.is_request() {
        "request failed".to_string()
    } else {
        "transport error".to_string()
    };
    format!("network: {reason} ({safe_url})")
}

#[tauri::command]
pub async fn http_request(req: HttpReqDto) -> Result<HttpRespDto, String> {
    tauri::async_runtime::spawn_blocking(move || send(req))
        .await
        .map_err(|e| format!("network: http task failed ({e})"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread;

    /// Small HTTP/1.1 stub: reads the request head and answers once.
    fn http_stub(listener: TcpListener) -> thread::JoinHandle<()> {
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let mut data = Vec::new();
            loop {
                let n = stream.read(&mut buf).expect("read");
                if n == 0 {
                    break;
                }
                data.extend_from_slice(&buf[..n]);
                if data.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&data);
            assert!(
                head.starts_with("POST /test"),
                "unexpected request head: {head}"
            );
            let body = b"hello";
            let mut response = Vec::new();
            response.extend_from_slice(b"HTTP/1.1 200 OK\r\n");
            response.extend_from_slice(b"Content-Type: text/plain\r\n");
            response.extend_from_slice(b"X-Test-Header: Yes\r\n");
            response
                .extend_from_slice(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes());
            response.extend_from_slice(body);
            let mut s: TcpStream = stream;
            s.write_all(&response).expect("write");
        })
    }

    #[test]
    fn request_roundtrip_and_header_lowercase() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = http_stub(listener);

        let req = HttpReqDto {
            method: "POST".to_string(),
            url: format!("http://127.0.0.1:{port}/test"),
            headers: vec![("X-Secret-Header".to_string(), "token-value".to_string())],
            body_b64: Some(base64::engine::general_purpose::STANDARD.encode(b"ping")),
            timeout_ms: Some(2000),
        };
        let resp = send(req).expect("send");

        assert_eq!(resp.status, 200);
        let header_value = |name: &str| -> Option<String> {
            resp.headers
                .iter()
                .find(|(n, _)| n.as_str() == name)
                .map(|(_, v)| v.clone())
        };
        // Header names are lower-cased.
        assert_eq!(header_value("x-test-header").as_deref(), Some("Yes"));
        assert_eq!(header_value("content-type").as_deref(), Some("text/plain"));
        assert_eq!(
            resp.body_b64,
            base64::engine::general_purpose::STANDARD.encode(b"hello")
        );

        // The stub thread asserts the request head it received.
        handle.join().expect("stub thread");
    }

    #[test]
    fn transport_error_is_prefixed_and_leaks_nothing() {
        // Port 1 has no listener in this environment; a connection attempt
        // fails immediately and must produce a "network:" message.
        let req = HttpReqDto {
            method: "GET".to_string(),
            url: "http://127.0.0.1:1/secret?token=hunter2".to_string(),
            headers: vec![("Authorization".to_string(), "secret-token".to_string())],
            body_b64: None,
            timeout_ms: Some(1000),
        };
        let err = send(req).expect_err("must fail");
        assert!(err.starts_with("network:"), "unexpected: {err}");
        // No query, no header values, no credentials in the message.
        assert!(!err.contains("hunter2"));
        assert!(!err.contains("secret-token"));
        assert!(!err.contains("?token"));
        // Host part may appear, without the query.
        assert!(err.contains("127.0.0.1:1/secret"));
    }

    #[test]
    fn invalid_url_and_body_rejected() {
        let req = HttpReqDto {
            method: "GET".to_string(),
            url: "not-a-url".to_string(),
            headers: vec![],
            body_b64: None,
            timeout_ms: None,
        };
        let err = send(req).expect_err("must fail");
        assert!(err.starts_with("network: invalid URL"), "unexpected: {err}");

        let req2 = HttpReqDto {
            method: "GET".to_string(),
            url: "http://127.0.0.1:9".to_string(),
            headers: vec![],
            body_b64: Some("%%not-base64%%".to_string()),
            timeout_ms: None,
        };
        let err2 = send(req2).expect_err("must fail");
        assert!(err2.contains("invalid base64 body"));
    }
}
