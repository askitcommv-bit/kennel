//! A minimal HTTP/1.0 client over plain TCP or TLS, shared by health checks and the supporters wall.
//! HTTP/1.0 with `Connection: close` keeps responses simple: no keep-alive, and servers
//! answer with a Content-Length or by closing (chunked bodies are still decoded, just in case).

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

pub struct Url<'a> {
    pub tls: bool,
    pub host: &'a str,
    pub port: u16,
    pub authority: &'a str,
    pub path: &'a str,
}

pub fn parse(url: &str) -> Result<Url<'_>, String> {
    let (tls, rest) = match (url.strip_prefix("http://"), url.strip_prefix("https://")) {
        (Some(r), _) => (false, r),
        (_, Some(r)) => (true, r),
        _ => return Err("URL must start with http:// or https://".into()),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().map_err(|_| "bad port in URL".to_string())?),
        None => (authority, if tls { 443 } else { 80 }),
    };
    Ok(Url { tls, host, port, authority, path })
}

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// `verify_tls: false` is for local dev servers, which usually have self-signed certificates.
async fn connect(u: &Url<'_>, verify_tls: bool) -> Result<Box<dyn Io>, String> {
    let tcp = TcpStream::connect((u.host, u.port)).await.map_err(|e| short_io(&e))?;
    if !u.tls {
        return Ok(Box::new(tcp));
    }
    let cx = tokio_native_tls::native_tls::TlsConnector::builder()
        .danger_accept_invalid_certs(!verify_tls)
        .danger_accept_invalid_hostnames(!verify_tls)
        .build()
        .map_err(|e| e.to_string())?;
    let stream = tokio_native_tls::TlsConnector::from(cx).connect(u.host, tcp).await.map_err(|e| format!("TLS: {e}"))?;
    Ok(Box::new(stream))
}

async fn send(s: &mut Box<dyn Io>, u: &Url<'_>, headers: &[(&str, &str)]) -> Result<(), String> {
    let mut req = format!("GET {} HTTP/1.0\r\nHost: {}\r\nUser-Agent: Kennel\r\nConnection: close\r\n", u.path, u.authority);
    for (k, v) in headers {
        // A header value can't carry a line break into the request.
        if v.contains(['\r', '\n']) {
            return Err(format!("bad value for header {k}"));
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.map_err(|e| short_io(&e))
}

fn status_of(head: &[u8]) -> Result<u16, String> {
    let line = String::from_utf8_lossy(head);
    line.split_whitespace().nth(1).and_then(|c| c.parse::<u16>().ok()).ok_or_else(|| "no HTTP response".to_string())
}

/// Only the status code; the rest of the response is never read. Callers bound it with a timeout.
pub async fn status(url: &str, verify_tls: bool) -> Result<u16, String> {
    let u = parse(url)?;
    let mut s = connect(&u, verify_tls).await?;
    send(&mut s, &u, &[]).await?;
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
    status_of(&buf[..got])
}

/// Status and body, read up to `max_bytes`. Callers bound it with a timeout.
pub async fn get(url: &str, headers: &[(&str, &str)], verify_tls: bool, max_bytes: usize) -> Result<(u16, Vec<u8>), String> {
    let u = parse(url)?;
    let mut s = connect(&u, verify_tls).await?;
    send(&mut s, &u, headers).await?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = s.read(&mut chunk).await.map_err(|e| short_io(&e))?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > max_bytes {
            return Err("response too large".into());
        }
    }
    split_response(&raw)
}

fn split_response(raw: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("incomplete HTTP response")?;
    let head = &raw[..end];
    let body = &raw[end + 4..];
    let code = status_of(head)?;
    let chunked = String::from_utf8_lossy(head)
        .lines()
        .any(|l| l.split_once(':').is_some_and(|(k, v)| k.trim().eq_ignore_ascii_case("transfer-encoding") && v.to_ascii_lowercase().contains("chunked")));
    Ok((code, if chunked { dechunk(body)? } else { body.to_vec() }))
}

fn dechunk(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let eol = body.windows(2).position(|w| w == b"\r\n").ok_or("bad chunked body")?;
        let size_line = String::from_utf8_lossy(&body[..eol]);
        let size = usize::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16).map_err(|_| "bad chunk size")?;
        body = &body[eol + 2..];
        if size == 0 {
            return Ok(out);
        }
        if body.len() < size {
            return Err("truncated chunked body".into());
        }
        out.extend_from_slice(&body[..size]);
        body = body.get(size + 2..).unwrap_or(&[]);
    }
}

pub fn short_io(e: &std::io::Error) -> String {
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
    fn parses_urls() {
        let u = parse("https://askit.fun/api/kennel-shoutouts.php").unwrap();
        assert!(u.tls);
        assert_eq!((u.host, u.port, u.path), ("askit.fun", 443, "/api/kennel-shoutouts.php"));
        let u = parse("http://127.0.0.1:8188").unwrap();
        assert_eq!((u.host, u.port, u.path, u.authority), ("127.0.0.1", 8188, "/", "127.0.0.1:8188"));
        assert!(parse("ftp://x/").is_err());
        assert_eq!(parse("http://x:port/").err().as_deref(), Some("bad port in URL"));
    }

    #[test]
    fn splits_plain_and_chunked_responses() {
        let (code, body) = split_response(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        assert_eq!((code, body.as_slice()), (200, b"{}".as_slice()));
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3;x=y\r\n:1}\r\n0\r\n\r\n";
        let (_, body) = split_response(raw).unwrap();
        assert_eq!(body, b"{\"a\":1}");
        let (code, _) = split_response(b"HTTP/1.0 404 Not Found\r\n\r\n").unwrap();
        assert_eq!(code, 404);
        assert!(split_response(b"garbage").is_err());
    }
}
