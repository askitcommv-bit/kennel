use crate::config::{Health, HealthKind};
use serde::Serialize;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

#[derive(Clone, Debug, Serialize)]
pub struct Probe {
    pub ok: bool,
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub at: u64,
}

fn result(ok: bool, t0: Instant, error: Option<String>) -> Probe {
    Probe { ok, ms: t0.elapsed().as_millis() as u64, error, at: crate::now_ms() }
}

pub async fn tcp(host: &str, port: u16, limit: Duration) -> Probe {
    let t0 = Instant::now();
    match timeout(limit, TcpStream::connect((host, port))).await {
        Ok(Ok(_)) => result(true, t0, None),
        Ok(Err(e)) => result(false, t0, Some(short_io(&e))),
        Err(_) => result(false, t0, Some("timeout".into())),
    }
}

/// Minimal HTTP/1.0 GET over plain TCP or TLS: enough for local health endpoints.
pub async fn http(url: &str, limit: Duration) -> Probe {
    let t0 = Instant::now();
    let (tls, rest) = match (url.strip_prefix("http://"), url.strip_prefix("https://")) {
        (Some(r), _) => (false, r),
        (_, Some(r)) => (true, r),
        _ => return result(false, t0, Some("URL must start with http:// or https://".into())),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => match p.parse::<u16>() {
            Ok(p) => (h, p),
            Err(_) => return result(false, t0, Some("bad port in URL".into())),
        },
        None => (authority, if tls { 443 } else { 80 }),
    };
    let fut = async {
        let tcp = TcpStream::connect((host, port)).await.map_err(|e| short_io(&e))?;
        if !tls {
            return status_code(tcp, path, authority).await;
        }
        // Local dev servers usually have self-signed certificates; reachability is what we check.
        let cx = tokio_native_tls::native_tls::TlsConnector::builder()
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true)
            .build()
            .map_err(|e| e.to_string())?;
        let stream = tokio_native_tls::TlsConnector::from(cx).connect(host, tcp).await.map_err(|e| format!("TLS: {e}"))?;
        status_code(stream, path, authority).await
    };
    match timeout(limit, fut).await {
        Ok(Ok(code)) if code < 500 => result(true, t0, None),
        Ok(Ok(code)) => result(false, t0, Some(format!("HTTP {code}"))),
        Ok(Err(e)) => result(false, t0, Some(e)),
        Err(_) => result(false, t0, Some("timeout".into())),
    }
}

async fn status_code<S: AsyncRead + AsyncWrite + Unpin>(mut s: S, path: &str, authority: &str) -> Result<u16, String> {
    let req = format!("GET {path} HTTP/1.0\r\nHost: {authority}\r\nUser-Agent: Kennel\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.map_err(|e| short_io(&e))?;
    let mut buf = [0u8; 64];
    let mut got = 0;
    while got < buf.len() {
        let n = s.read(&mut buf[got..]).await.map_err(|e| short_io(&e))?;
        if n == 0 {
            break;
        }
        got += n;
        if buf[..got].contains(&b'\n') {
            break;
        }
    }
    let line = String::from_utf8_lossy(&buf[..got]);
    line.split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .ok_or_else(|| "no HTTP response".to_string())
}

pub async fn probe(h: &Health, service_port: Option<u16>) -> Probe {
    let limit = Duration::from_millis(h.timeout_ms.max(100.0) as u64);
    match h.kind {
        HealthKind::Tcp => match service_port {
            Some(p) => tcp("127.0.0.1", p, limit).await,
            None => result(false, Instant::now(), Some("no port configured".into())),
        },
        // A bare path ("/system_stats") is checked on the service's own port, so it follows port changes.
        HealthKind::Http => match (h.url.as_deref().unwrap_or(""), service_port) {
            (path, Some(p)) if path.starts_with('/') => http(&format!("http://127.0.0.1:{p}{path}"), limit).await,
            (path, None) if path.starts_with('/') => result(false, Instant::now(), Some("no port to check this path on".into())),
            (url, _) => http(url, limit).await,
        },
        HealthKind::None => result(true, Instant::now(), None),
    }
}

fn short_io(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::ConnectionRefused => "connection refused".into(),
        std::io::ErrorKind::ConnectionReset => "connection reset".into(),
        std::io::ErrorKind::TimedOut => "timeout".into(),
        _ => e.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_schemes_and_reports_refused_tls() {
        tauri::async_runtime::block_on(async {
            let p = http("ftp://127.0.0.1/", Duration::from_secs(2)).await;
            assert_eq!(p.error.as_deref(), Some("URL must start with http:// or https://"));
            let p = http("https://127.0.0.1:1/", Duration::from_secs(2)).await;
            assert!(!p.ok && p.error.as_deref() != Some("URL must start with http:// or https://"), "{p:?}");
        });
    }

    /// Needs internet; run with: cargo test --release -- --ignored
    #[test]
    #[ignore]
    fn https_probe_reaches_a_real_server() {
        tauri::async_runtime::block_on(async {
            let p = http("https://www.rust-lang.org/", Duration::from_secs(10)).await;
            assert!(p.ok, "{p:?}");
        });
    }
}
