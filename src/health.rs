use crate::config::{Health, HealthKind};
use serde::Serialize;
use std::time::{Duration, Instant};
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
        Ok(Err(e)) => result(false, t0, Some(crate::http::short_io(&e))),
        Err(_) => result(false, t0, Some("timeout".into())),
    }
}

/// GET over plain TCP or TLS: enough for local health endpoints. Any status below 500 counts as up.
pub async fn http(url: &str, limit: Duration) -> Probe {
    let t0 = Instant::now();
    // Local dev servers usually have self-signed certificates; reachability is what we check.
    match timeout(limit, crate::http::status(url, false)).await {
        Ok(Ok(code)) if code < 500 => result(true, t0, None),
        Ok(Ok(code)) => result(false, t0, Some(format!("HTTP {code}"))),
        Ok(Err(e)) => result(false, t0, Some(e)),
        Err(_) => result(false, t0, Some("timeout".into())),
    }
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
