//! `net.http` —— 供宿主内部组件（如 isomorphic-git 的 `HttpClient` 适配）使用的受限 HTTP 传输。
//!
//! 设计边界：
//! - 仅 `http://` / `https://` URL 与 `GET` / `POST` 方法；自定义头校验合法性（防 CRLF 注入）。
//! - 默认不跟随重定向（`redirect::Policy::none()`），重定向与鉴权头裁剪由上层共享 TS 接管。
//! - 二进制 body 直接走 SEP 帧 body 字段（不 base64），响应 body 大小严格受协商帧上限约束，超限报错不截断。
//! - 与 `allow_process=false` 正交：只做网络请求，不 spawn 本地进程。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;

use crate::mcp_ops::ensure_rustls_provider;
use crate::protocol::SepError;

const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const CONNECT_TIMEOUT_SECS: u64 = 10;
const FRAME_META_RESERVE_BYTES: usize = 256 * 1024;

#[derive(Debug, Deserialize)]
pub struct HttpRequestParams {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

fn default_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseResult {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub method: String,
    pub headers: BTreeMap<String, String>,
}

struct HttpRuntime {
    rt: tokio::runtime::Runtime,
    client: reqwest::Client,
}

static HTTP_RT: OnceLock<HttpRuntime> = OnceLock::new();

fn runtime() -> Result<&'static HttpRuntime, SepError> {
    if let Some(rt) = HTTP_RT.get() {
        return Ok(rt);
    }
    ensure_rustls_provider();
    let built = (|| -> Result<HttpRuntime, SepError> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| SepError::new("HTTP_ERROR", format!("failed to build http runtime: {e}")))?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
            .pool_max_idle_per_host(4)
            .build()
            .map_err(|e| SepError::new("HTTP_ERROR", format!("failed to build http client: {e}")))?;
        Ok(HttpRuntime { rt, client })
    })();
    match built {
        Ok(rt) => Ok(HTTP_RT.get_or_init(|| rt)),
        Err(e) => Err(e),
    }
}

pub fn handle_http_request(
    params: HttpRequestParams,
    body: &[u8],
    max_frame_bytes: usize,
) -> Result<(HttpResponseResult, Vec<u8>), SepError> {
    let parsed = reqwest::Url::parse(&params.url)
        .map_err(|e| SepError::new("EINVAL", format!("invalid url: {e}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(SepError::new("EINVAL", "only http and https URLs are supported"));
    }

    let method_upper = params.method.to_ascii_uppercase();
    let method = match method_upper.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        _ => return Err(SepError::new("EINVAL", "only GET and POST methods are supported")),
    };

    let mut header_map = reqwest::header::HeaderMap::new();
    for (k, v) in &params.headers {
        let name = reqwest::header::HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| SepError::new("EINVAL", format!("invalid header name '{k}': {e}")))?;
        let value = reqwest::header::HeaderValue::from_str(v)
            .map_err(|e| SepError::new("EINVAL", format!("invalid header value for '{k}': {e}")))?;
        header_map.insert(name, value);
    }

    let cap_from_frame = max_frame_bytes.saturating_sub(FRAME_META_RESERVE_BYTES).max(1024);
    let cap = params.max_bytes.unwrap_or(cap_from_frame).min(cap_from_frame);
    let timeout = Duration::from_millis(
        params
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(500, 180_000),
    );

    let rt = runtime()?;
    rt.rt.block_on(async move {
        let req = rt
            .client
            .request(method, parsed)
            .headers(header_map)
            .timeout(timeout);
        let req = if body.is_empty() {
            req
        } else {
            req.body(body.to_vec())
        };
        let mut resp = req
            .send()
            .await
            .map_err(|e| SepError::new("HTTP_ERROR", format!("HTTP request failed: {e}")))?;

        if let Some(len) = resp.content_length() {
            if len > cap as u64 {
                return Err(SepError::new(
                    "HTTP_BODY_TOO_LARGE",
                    format!("HTTP response body {len} bytes exceeds limit {cap}"),
                ));
            }
        }

        let status = resp.status().as_u16();
        let status_text = resp
            .status()
            .canonical_reason()
            .unwrap_or("")
            .to_string();
        let final_url = resp.url().to_string();
        let mut out_headers = BTreeMap::new();
        for (k, v) in resp.headers().iter() {
            if let Ok(val) = v.to_str() {
                out_headers.insert(k.as_str().to_ascii_lowercase(), val.to_string());
            }
        }

        let mut buf: Vec<u8> = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if buf.len().saturating_add(chunk.len()) > cap {
                        return Err(SepError::new(
                            "HTTP_BODY_TOO_LARGE",
                            format!("HTTP response body exceeds limit {cap} bytes"),
                        ));
                    }
                    buf.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return Err(SepError::new(
                        "HTTP_ERROR",
                        format!("failed reading HTTP response body: {e}"),
                    ))
                }
            }
        }

        Ok((
            HttpResponseResult {
                status,
                status_text,
                url: final_url,
                method: method_upper,
                headers: out_headers,
            },
            buf,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn spawn_test_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            for stream in listener.incoming().take(8) {
                let Ok(mut s) = stream else { break };
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).unwrap_or(0) == 0 {
                    continue;
                }
                let mut content_len = 0usize;
                let mut got_auth = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_len = rest.trim().parse().unwrap_or(0);
                    }
                    if let Some(pos) = lower.find("authorization:") {
                        got_auth = format!("auth:{}", line[pos + 14..].trim());
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                }
                let mut body = vec![0u8; content_len];
                let _ = reader.read_exact(&mut body);
                let response = if first.starts_with("GET /redirect") {
                    "HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    let mut reply_bytes = Vec::new();
                    reply_bytes.extend_from_slice(got_auth.as_bytes());
                    reply_bytes.push(b'|');
                    reply_bytes.extend_from_slice(&body);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        reply_bytes.len()
                    );
                    let mut out = hdr.into_bytes();
                    out.extend_from_slice(&reply_bytes);
                    let _ = s.write_all(&out);
                    let _ = s.flush();
                    continue
                };
                let _ = s.write_all(response.as_bytes());
                let _ = s.flush();
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn http_get_post_binary_and_redirect_policy() {
        let base = spawn_test_server();
        let (meta, body) = handle_http_request(
            HttpRequestParams {
                url: format!("{base}/hello"),
                method: "GET".into(),
                headers: BTreeMap::from([("authorization".into(), "Bearer secret-tok".into())]),
                timeout_ms: Some(5000),
                max_bytes: None,
            },
            &[],
            16 * 1024 * 1024,
        )
        .unwrap();
        assert_eq!(meta.status, 200);
        assert_eq!(
            String::from_utf8(body).unwrap(),
            "auth:Bearer secret-tok|".to_string()
        );
        assert_eq!(meta.headers.get("content-type").unwrap(), "application/octet-stream");

        let (post_meta, post_body) = handle_http_request(
            HttpRequestParams {
                url: format!("{base}/push"),
                method: "POST".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                max_bytes: None,
            },
            b"\x00\xffbinary-pack",
            16 * 1024 * 1024,
        )
        .unwrap();
        assert_eq!(post_meta.status, 200);
        assert_eq!(post_body, b"|\x00\xffbinary-pack".to_vec());

        let (redir_meta, _) = handle_http_request(
            HttpRequestParams {
                url: format!("{base}/redirect"),
                method: "GET".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                max_bytes: None,
            },
            &[],
            16 * 1024 * 1024,
        )
        .unwrap();
        assert_eq!(redir_meta.status, 302, "redirect must NOT be followed automatically");
    }

    #[test]
    fn http_rejects_non_http_scheme_and_oversized_body() {
        let err = handle_http_request(
            HttpRequestParams {
                url: "file:///etc/passwd".into(),
                method: "GET".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                max_bytes: None,
            },
            &[],
            16 * 1024 * 1024,
        )
        .unwrap_err();
        assert_eq!(err.code, "EINVAL");

        let base = spawn_test_server();
        let err2 = handle_http_request(
            HttpRequestParams {
                url: format!("{base}/hello"),
                method: "GET".into(),
                headers: BTreeMap::new(),
                timeout_ms: None,
                max_bytes: Some(0),
            },
            &[],
            16 * 1024 * 1024,
        )
        .unwrap_err();
        assert_eq!(err2.code, "HTTP_BODY_TOO_LARGE");
    }
}
