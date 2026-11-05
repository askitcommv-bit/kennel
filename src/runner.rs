//! The app's connection to kennel-runner.exe, which owns the service processes (see host.rs).
//! Starts the runner when it isn't there, and reconnects if the connection drops.

use crate::supervisor::lock;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

pub enum Event {
    /// Connected; these processes are already running (or exited while no app was connected).
    Hello(Vec<(String, u32, Value)>),
    Spawned(String, u32),
    Failed(String, String),
    Out(String, &'static str, String),
    Exit(String, i64),
    /// The connection dropped. If the runner itself died, so did every service.
    Lost,
}

#[derive(Default)]
pub struct Runner {
    tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
}

impl Runner {
    fn send(&self, v: Value) -> bool {
        lock(&self.tx).as_ref().is_some_and(|t| t.send(v.to_string() + "\n").is_ok())
    }

    /// False when the runner isn't connected.
    pub fn spawn(&self, key: &str, command: &str, cwd: &Path, env: Value, meta: Value) -> bool {
        self.send(json!({ "op": "spawn", "key": key, "command": command, "cwd": cwd, "env": env, "meta": meta }))
    }

    pub fn kill(&self, key: &str) {
        self.send(json!({ "op": "kill", "key": key }));
    }

    /// Keeps a connection to the runner for `home`, forever.
    pub async fn run(&self, home: PathBuf, events: mpsc::UnboundedSender<Event>) {
        loop {
            match connect(&home).await {
                Some(stream) => {
                    self.session(stream, &home, &events).await;
                    let _ = events.send(Event::Lost);
                }
                None => tokio::time::sleep(Duration::from_secs(2)).await,
            }
        }
    }

    async fn session(&self, stream: TcpStream, home: &Path, events: &mpsc::UnboundedSender<Event>) {
        let (r, mut w) = stream.into_split();
        let token = read_info(home).map(|i| i["token"].clone()).unwrap_or_default();
        if w.write_all((json!({ "token": token }).to_string() + "\n").as_bytes()).await.is_err() {
            return;
        }
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let writer = crate::spawn(async move {
            while let Some(line) = rx.recv().await {
                if w.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let mut lines = BufReader::new(r).lines();
        let mut greeted = false;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            let key = v["key"].as_str().unwrap_or_default().to_string();
            let ev = match v["ev"].as_str().unwrap_or_default() {
                "hello" => {
                    greeted = true;
                    *lock(&self.tx) = Some(tx.clone());
                    let procs = v["procs"].as_array().into_iter().flatten();
                    Event::Hello(
                        procs
                            .map(|p| (p["key"].as_str().unwrap_or_default().to_string(), p["pid"].as_u64().unwrap_or(0) as u32, p["meta"].clone()))
                            .collect(),
                    )
                }
                "spawned" => Event::Spawned(key, v["pid"].as_u64().unwrap_or(0) as u32),
                "failed" => Event::Failed(key, v["error"].as_str().unwrap_or_default().to_string()),
                "out" => Event::Out(key, if v["s"] == "err" { "err" } else { "out" }, v["d"].as_str().unwrap_or_default().to_string()),
                "exit" => Event::Exit(key, v["code"].as_i64().unwrap_or(-1)),
                _ => continue,
            };
            if !greeted {
                continue;
            }
            let _ = events.send(ev);
        }
        *lock(&self.tx) = None;
        writer.abort();
    }
}

fn read_info(home: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(crate::host_file(home)).ok()?).ok()
}

async fn try_connect(home: &Path) -> Option<TcpStream> {
    let port = read_info(home)?["port"].as_u64()? as u16;
    tokio::time::timeout(Duration::from_millis(500), TcpStream::connect(("127.0.0.1", port))).await.ok()?.ok()
}

/// Connects to the runner, starting it first when nothing answers.
async fn connect(home: &Path) -> Option<TcpStream> {
    if let Some(s) = try_connect(home).await {
        return Some(s);
    }
    launch(home);
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Some(s) = try_connect(home).await {
            return Some(s);
        }
    }
    None
}

#[cfg(not(test))]
fn launch(home: &Path) {
    use crate::supervisor::CREATE_NO_WINDOW;
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x8;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let Ok(exe) = std::env::current_exe() else { return };
    let runner = exe.with_file_name("kennel-runner.exe");
    let flags = CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    // Break away from whatever job started Kennel (a terminal, an installer), so closing that
    // doesn't take the runner along. Not every job allows it.
    let start = |flags| std::process::Command::new(&runner).arg("--home").arg(home).creation_flags(flags).spawn();
    if start(flags | CREATE_BREAKAWAY_FROM_JOB).is_err() {
        let _ = start(flags);
    }
}

/// Tests run the runner in-process.
#[cfg(test)]
fn launch(home: &Path) {
    let home = home.to_path_buf();
    std::thread::spawn(move || crate::host::serve(&home, false));
}
