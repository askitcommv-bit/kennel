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
    let r = read_response(&mut s, max_bytes, &mut |_, _| {}).await?;
    Ok((r.code, r.body))
}

/// A GET for downloads, such as GitHub release files, which redirect to a storage host.
/// Follows up to five redirects, never from https to http, and always checks certificates.
/// `progress` gets (body bytes so far, Content-Length if the server sent one) for the final answer.
/// A connection that sends nothing for `IDLE` fails; callers needn't bound the whole download.
pub async fn download(
    url: &str,
    headers: &[(&str, &str)],
    max_bytes: usize,
    mut progress: impl FnMut(usize, Option<usize>) + Send,
) -> Result<(u16, Vec<u8>), String> {
    let mut url = url.to_string();
    for _ in 0..=5 {
        let u = parse(&url)?;
        let mut s = connect(&u, true).await?;
        send(&mut s, &u, headers).await?;
        let r = read_response(&mut s, max_bytes, &mut progress).await?;
        if !matches!(r.code, 301 | 302 | 303 | 307 | 308) {
            return Ok((r.code, r.body));
        }
        let next = redirect_target(&u, header(&r.head, "location").ok_or("redirect without a Location")?)?;
        if u.tls && !next.starts_with("https://") {
            return Err("refused a redirect from https to http".into());
        }
        url = next;
    }
    Err("too many redirects".into())
}

fn redirect_target(from: &Url<'_>, location: &str) -> Result<String, String> {
    if location.starts_with("https://") || location.starts_with("http://") {
        Ok(location.to_string())
    } else if location.starts_with('/') {
        Ok(format!("{}://{}{location}", if from.tls { "https" } else { "http" }, from.authority))
    } else {
        Err(format!("unsupported redirect: {location}"))
    }
}

/// How long a read may wait for the next bytes.
const IDLE: std::time::Duration = std::time::Duration::from_secs(30);

struct Response {
    code: u16,
    head: String,
    body: Vec<u8>,
}

/// Reads to the end of the response. Progress is only reported for a 200 answer, so redirects
/// and errors don't flash through a progress bar.
async fn read_response(s: &mut Box<dyn Io>, max_bytes: usize, progress: &mut (dyn FnMut(usize, Option<usize>) + Send)) -> Result<Response, String> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    // Once the header block is in: where the body starts, and its announced length.
    let mut body_at: Option<(usize, bool, Option<usize>)> = None;
    loop {
        let n = tokio::time::timeout(IDLE, s.read(&mut chunk)).await.map_err(|_| "timeout".to_string())?.map_err(|e| short_io(&e))?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.len() > max_bytes {
            return Err("response too large".into());
        }
        if body_at.is_none() {
            if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&raw[..end]);
                let len = header(&head, "content-length").and_then(|v| v.parse().ok());
                body_at = Some((end + 4, status_of(head.as_bytes()) == Ok(200), len));
            }
        }
        if let Some((start, true, len)) = body_at {
            progress(raw.len() - start, len);
        }
    }
    split_response(&raw)
}

/// The value of the first header called `name` (any case) in a raw header block.
fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|l| l.split_once(':').filter(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim()))
}

fn split_response(raw: &[u8]) -> Result<Response, String> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("incomplete HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
    let body = &raw[end + 4..];
    let code = status_of(head.as_bytes())?;
    let chunked = header(&head, "transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let body = if chunked { dechunk(body)? } else { body.to_vec() };
    Ok(Response { code, head, body })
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
        let r = split_response(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        assert_eq!((r.code, r.body.as_slice()), (200, b"{}".as_slice()));
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3;x=y\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(split_response(raw).unwrap().body, b"{\"a\":1}");
        assert_eq!(split_response(b"HTTP/1.0 404 Not Found\r\n\r\n").unwrap().code, 404);
        assert!(split_response(b"garbage").is_err());
    }

    #[test]
    fn reads_headers_and_redirects() {
        let r = split_response(b"HTTP/1.1 302 Found\r\nlocation: https://objects.example.com/f.zip?sig=1\r\nContent-Length: 0\r\n\r\n").unwrap();
        assert_eq!(header(&r.head, "Location"), Some("https://objects.example.com/f.zip?sig=1"));
        assert_eq!(header(&r.head, "x-missing"), None);
        let from = parse("https://github.com/a/b/releases/download/v1/f.zip").unwrap();
        assert_eq!(redirect_target(&from, "/other/path").unwrap(), "https://github.com/other/path");
        assert_eq!(redirect_target(&from, "https://cdn.example.com/x").unwrap(), "https://cdn.example.com/x");
        assert!(redirect_target(&from, "relative/path").is_err());
    }
}
