//! The runner: a small background process that owns the services' processes, so the Kennel app
//! can quit or be updated while they keep running. It only starts commands (each in its own job
//! object), passes their output on, reports exits and kills on request. The watchdog, health
//! checks and config all live in the app, so this part should rarely need to change.
//!
//! Protocol: JSON lines over 127.0.0.1, address and token in `<home>\runner.json`.
//! The app's first line is `{"token":..}`. Then:
//!   runner → app: {"ev":"hello","v":1,"procs":[{key,pid,meta}]} once, then
//!                 {"ev":"spawned",key,pid} {"ev":"failed",key,error}
//!                 {"ev":"out",key,s:"out"|"err",d} {"ev":"exit",key,code}
//!   app → runner: {"op":"spawn",key,command,cwd,env,meta} {"op":"kill",key}
//! While no app is connected, events are queued (oldest output dropped past 8 MB; exits are kept).

use crate::job::Job;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const PROTOCOL: u64 = 1;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const QUEUE_MAX_BYTES: usize = 8 << 20;
const CHUNK_MAX: usize = 64 * 1024;
/// With nothing running and no app connected, the runner exits after this long.
const IDLE_EXIT: Duration = Duration::from_secs(30);

struct Proc {
    pid: u32,
    meta: Value,
    job: Option<Job>,
    /// Exited, but the app hasn't been told yet.
    exited: bool,
}

#[derive(Default)]
struct Host {
    procs: HashMap<String, Proc>,
    client: Option<(u64, TcpStream)>,
    queue: VecDeque<(bool, String)>,
    queued_bytes: usize,
}

type Shared = Arc<Mutex<Host>>;

fn lock(h: &Shared) -> MutexGuard<'_, Host> {
    h.lock().unwrap_or_else(|e| e.into_inner())
}

impl Host {
    fn send(&mut self, v: Value) -> bool {
        let line = v.to_string() + "\n";
        if let Some((_, c)) = self.client.as_mut() {
            if c.write_all(line.as_bytes()).is_ok() {
                return true;
            }
            self.client = None;
        }
        let is_out = v["ev"] == "out";
        self.queued_bytes += line.len();
        self.queue.push_back((is_out, line));
        while self.queued_bytes > QUEUE_MAX_BYTES {
            let Some(i) = self.queue.iter().position(|(out, _)| *out) else { break };
            let (_, l) = self.queue.remove(i).unwrap();
            self.queued_bytes -= l.len();
        }
        false
    }
}

pub fn runner_file(home: &Path) -> PathBuf {
    home.join("runner.json")
}

/// Serves until idle (when `idle_exit`), or forever.
pub fn serve(home: &Path, idle_exit: bool) -> std::io::Result<()> {
    // Another runner for this home already answering? Then there's nothing to do.
    if let Ok(info) = std::fs::read_to_string(runner_file(home)).map(|t| serde_json::from_str::<Value>(&t).unwrap_or_default()) {
        if let Some(port) = info["port"].as_u64() {
            let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port as u16));
            if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
                return Ok(());
            }
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let token = token();
    let info = json!({ "v": PROTOCOL, "port": listener.local_addr()?.port(), "token": token, "pid": std::process::id() });
    std::fs::create_dir_all(home)?;
    std::fs::write(runner_file(home), info.to_string())?;

    let host: Shared = Arc::default();
    if idle_exit {
        let (host, file) = (host.clone(), runner_file(home));
        std::thread::spawn(move || {
            let mut idle_since = Instant::now();
            loop {
                std::thread::sleep(Duration::from_secs(2));
                let h = lock(&host);
                if h.client.is_some() || h.procs.values().any(|p| !p.exited) {
                    idle_since = Instant::now();
                } else if idle_since.elapsed() > IDLE_EXIT {
                    let _ = std::fs::remove_file(&file);
                    std::process::exit(0);
                }
            }
        });
    }
    let mut next_id = 0;
    for conn in listener.incoming().flatten() {
        next_id += 1;
        let (host, token, id) = (host.clone(), token.clone(), next_id);
        std::thread::spawn(move || client(host, conn, &token, id));
    }
    Ok(())
}

fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    (0..2)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos() + i);
            h.write_u32(std::process::id());
            format!("{:016x}", h.finish())
        })
        .collect()
}

fn client(host: Shared, conn: TcpStream, token: &str, id: u64) {
    let _ = conn.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(match conn.try_clone() {
        Ok(c) => c,
        Err(_) => return,
    });
    let mut first = String::new();
    if reader.read_line(&mut first).is_err() || serde_json::from_str::<Value>(&first).unwrap_or_default()["token"] != token {
        return;
    }
    let _ = reader.get_ref().set_read_timeout(None);
    // A stalled app must not stall the services' output pipes for long.
    let _ = conn.set_write_timeout(Some(Duration::from_secs(5)));
    {
        let mut h = lock(&host);
        let procs: Vec<Value> = h.procs.iter().map(|(k, p)| json!({ "key": k, "pid": p.pid, "meta": p.meta })).collect();
        let mut w = match conn.try_clone() {
            Ok(w) => w,
            Err(_) => return,
        };
        let mut ok = w.write_all((json!({ "ev": "hello", "v": PROTOCOL, "procs": procs }).to_string() + "\n").as_bytes()).is_ok();
        for (_, line) in h.queue.drain(..) {
            ok = ok && w.write_all(line.as_bytes()).is_ok();
        }
        h.queued_bytes = 0;
        if !ok {
            return;
        }
        h.procs.retain(|_, p| !p.exited);
        // The newest app wins; an older connection is simply dropped.
        h.client = Some((id, w));
    }
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let key = msg["key"].as_str().unwrap_or_default().to_string();
        match msg["op"].as_str() {
            Some("spawn") => spawn(&host, key, &msg),
            Some("kill") => {
                if let Some(p) = lock(&host).procs.get(&key).filter(|p| !p.exited) {
                    kill(p);
                }
            }
            _ => {}
        }
    }
    let mut h = lock(&host);
    if h.client.as_ref().is_some_and(|(c, _)| *c == id) {
        h.client = None;
    }
}

fn kill(p: &Proc) {
    if let Some(j) = &p.job {
        j.terminate();
    } else {
        let _ = Command::new("taskkill")
            .args(["/PID", &p.pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn spawn(host: &Shared, key: String, msg: &Value) {
    let mut cmd = Command::new("cmd.exe");
    cmd.raw_arg(format!("/d /s /c \"{}\"", msg["command"].as_str().unwrap_or_default()))
        .current_dir(msg["cwd"].as_str().unwrap_or("."))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        // Inherited from whatever launched Kennel (some shells set it); it stops cmd finding an exe in cwd.
        .env_remove("NoDefaultCurrentDirectoryInExePath");
    if let Some(env) = msg["env"].as_object() {
        cmd.envs(env.iter().map(|(k, v)| (k, v.as_str().unwrap_or_default())));
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            lock(host).send(json!({ "ev": "failed", "key": key, "error": e.to_string() }));
            return;
        }
    };
    let pid = child.id();
    let job = Job::new().filter(|j| j.assign(child.as_raw_handle()));
    {
        let mut h = lock(host);
        h.procs.insert(key.clone(), Proc { pid, meta: msg["meta"].clone(), job, exited: false });
        h.send(json!({ "ev": "spawned", "key": key, "pid": pid }));
    }
    let (done_tx, done_rx) = mpsc::channel();
    let streams: [(Option<Box<dyn Read + Send>>, &str); 2] = [
        (child.stdout.take().map(|o| Box::new(o) as Box<dyn Read + Send>), "out"),
        (child.stderr.take().map(|e| Box::new(e) as Box<dyn Read + Send>), "err"),
    ];
    let mut readers = 0;
    for (r, s) in streams {
        let Some(r) = r else { continue };
        readers += 1;
        let (host, key, done) = (host.clone(), key.clone(), done_tx.clone());
        std::thread::spawn(move || {
            forward(r, |d| {
                lock(&host).send(json!({ "ev": "out", "key": key, "s": s, "d": String::from_utf8_lossy(d) }));
            });
            let _ = done.send(());
        });
    }
    let host = host.clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).map(i64::from).unwrap_or(-1);
        // Let the output drain, but don't wait on a grandchild that kept a pipe open.
        for _ in 0..readers {
            let _ = done_rx.recv_timeout(Duration::from_secs(1));
        }
        let mut h = lock(&host);
        let delivered = h.send(json!({ "ev": "exit", "key": key, "code": code }));
        if delivered {
            h.procs.remove(&key);
        } else if let Some(p) = h.procs.get_mut(&key) {
            p.exited = true;
            p.job = None; // closes the job: anything the command left behind goes with it
        }
    });
}

/// Passes output on in chunks cut after a line end, so a UTF-8 character is never split.
fn forward(mut r: impl Read, mut emit: impl FnMut(&[u8])) {
    let mut buf = vec![0u8; 16 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let n = match r.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buf[..n]);
        if let Some(cut) = pending.iter().rposition(|&b| b == b'\n' || b == b'\r') {
            let rest = pending.split_off(cut + 1);
            emit(&pending);
            pending = rest;
        } else if pending.len() > CHUNK_MAX {
            emit(&pending);
            pending.clear();
        }
    }
    if !pending.is_empty() {
        emit(&pending);
    }
}
