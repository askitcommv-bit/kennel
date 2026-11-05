//! Process supervision. Each service is an actor task that owns its child process,
//! restart/health timers and crash history; everything else talks to it through `Msg`.
//! Readers (UI, commands) only take short locks on the `Shared` snapshot.

use crate::config::{self, Config, Group, HealthKind, Mode, Paths, Profile, ServiceCfg};
use crate::health::{self, Probe};
use crate::runner::{Event, Runner};
use crate::{now_ms, spawn};
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::future::Future;
use std::io::{LineWriter, Write};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

const LOG_LINES: usize = 3000;
// Per-service log file cap; the previous file is kept as <id>.log.1, so at most ~2× this on disk.
const LOG_FILE_MAX: u64 = if cfg!(test) { 64 * 1024 } else { 5 * 1024 * 1024 };
const MAX_LINE_BYTES: usize = 64 * 1024;
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static SEQ: AtomicU64 = AtomicU64::new(0);
// Process generations are unique across app restarts: an adopted process keeps its key.
static GEN: LazyLock<AtomicU64> = LazyLock::new(|| AtomicU64::new(now_ms() * 1000));
// Everything except SGR colour codes, which the UI renders.
static ANSI_NON_SGR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-9;?]*[A-La-ln-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]").unwrap()
});
static ANSI_SGR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*m").unwrap());

/// Poison-tolerant lock: a panic in one task must not wedge the whole supervisor.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- data shared with the UI ------------------------------------------------

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    #[default]
    Stopped,
    Starting,
    Running,
    /// Loop mode, between runs.
    Idle,
    /// Waiting for dependencies.
    Waiting,
    Stopping,
    /// Crashed, restart scheduled.
    Backoff,
    Unhealthy,
    /// Crash-loop guard tripped.
    Failed,
    Crashed,
    Exited,
    /// Port held by a process Kennel didn't start.
    External,
}

impl State {
    pub fn is_up(self) -> bool {
        matches!(self, State::Running | State::Idle | State::External)
    }
    pub fn needs_attention(self) -> bool {
        matches!(self, State::Failed | State::Crashed | State::Unhealthy | State::Backoff)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastExit {
    pub code: i64,
    pub at: u64,
    pub ran_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Runtime {
    pub state: State,
    pub note: Option<String>,
    pub pid: Option<u32>,
    pub started_at: Option<u64>,
    pub ready_at: Option<u64>,
    pub last_exit: Option<LastExit>,
    pub restarts: u32,
    pub runs: u32,
    pub recent_crashes: u32,
    pub health: Option<Probe>,
    pub health_fails: u32,
    pub next_start_at: Option<u64>,
    /// Running, but with a command/cwd/env that has since been edited: a restart applies it.
    pub stale: bool,
    #[serde(skip)]
    pub want: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub cfg: ServiceCfg,
    pub rt: Runtime,
}

#[derive(Clone, Debug, Serialize)]
pub struct LogLine {
    pub n: u64,
    pub t: u64,
    pub id: String,
    pub s: &'static str,
    pub x: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rep: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct WatchEvent {
    pub t: u64,
    pub id: Option<String>,
    pub level: &'static str,
    pub msg: String,
}

/// Something worth a Windows notification: a crash, a hang, a give-up or a recovery.
/// The body always says what Kennel is doing about it.
#[derive(Clone, Debug)]
pub struct Alert {
    pub title: String,
    pub body: String,
}

pub enum UiEvent {
    Service(Snapshot),
    Log(LogLine),
    Event(WatchEvent),
    Alert(Alert),
    /// services.json was edited outside Kennel and has been applied.
    Reloaded,
}

pub struct Ctx {
    sink: mpsc::UnboundedSender<UiEvent>,
    log_dir: PathBuf,
    home: PathBuf,
    exe: String,
    events: Mutex<VecDeque<WatchEvent>>,
    pub notify_crashes: std::sync::atomic::AtomicBool,
    runner: Runner,
    /// True while connected to the runner and it has said which processes are still running.
    runner_ready: watch::Sender<bool>,
    /// Where each running process's output and exit go, by runner key.
    routes: Mutex<HashMap<String, Route>>,
}

struct Route {
    shared: Arc<Mutex<Shared>>,
    tx: mpsc::UnboundedSender<Msg>,
    gen: u64,
    out: Splitter,
    err: Splitter,
}

impl Ctx {
    fn send(&self, e: UiEvent) {
        let _ = self.sink.send(e);
    }
    pub fn event(&self, id: Option<&str>, level: &'static str, msg: String) {
        let e = WatchEvent { t: now_ms(), id: id.map(str::to_string), level, msg };
        {
            let mut ev = lock(&self.events);
            ev.push_back(e.clone());
            while ev.len() > 500 {
                ev.pop_front();
            }
        }
        self.send(UiEvent::Event(e));
    }
}

/// The parts of a config that only take effect when the process (re)starts.
#[derive(PartialEq, Serialize, serde::Deserialize)]
struct Launch {
    command: String,
    cwd: Option<String>,
    env: std::collections::BTreeMap<String, String>,
    port: Option<u16>,
}

impl Launch {
    fn of(cfg: &ServiceCfg) -> Self {
        Launch { command: cfg.command.trim().to_string(), cwd: cfg.cwd.clone(), env: cfg.env.clone(), port: cfg.effective_port() }
    }
}

pub struct Shared {
    pub cfg: ServiceCfg,
    pub rt: Runtime,
    pub logs: VecDeque<LogLine>,
    crash_times: VecDeque<u64>,
    last_progress: bool,
    ready_re: Option<Regex>,
    log_file: Option<LineWriter<File>>,
    log_bytes: u64,
    /// What the current process was started with.
    launched: Option<Launch>,
}

impl Shared {
    fn new(cfg: ServiceCfg) -> Self {
        Shared {
            ready_re: compile_ready(&cfg.ready_pattern),
            cfg,
            rt: Runtime::default(),
            logs: VecDeque::new(),
            crash_times: VecDeque::new(),
            last_progress: false,
            log_file: None,
            log_bytes: 0,
            launched: None,
        }
    }

    /// Opens the service log for appending, first moving it to .log.1 when over the cap.
    fn open_log(&mut self, dir: &std::path::Path) {
        let path = dir.join(format!("{}.log", self.cfg.id));
        let mut size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size > LOG_FILE_MAX && std::fs::rename(&path, path.with_extension("log.1")).is_ok() {
            size = 0;
        }
        self.log_file = OpenOptions::new().create(true).append(true).open(&path).ok().map(LineWriter::new);
        self.log_bytes = size;
    }

    fn set_cfg(&mut self, cfg: ServiceCfg) {
        self.ready_re = compile_ready(&cfg.ready_pattern);
        self.cfg = cfg;
    }

    pub fn snapshot(&self) -> Snapshot {
        let mut rt = self.rt.clone();
        let since = now_ms().saturating_sub((self.cfg.watchdog.window_sec * 1000.0) as u64);
        rt.recent_crashes = self.crash_times.iter().filter(|&&t| t >= since).count() as u32;
        rt.stale = rt.pid.is_some() && self.launched.as_ref().is_some_and(|l| *l != Launch::of(&self.cfg));
        Snapshot { cfg: self.cfg.clone(), rt }
    }
}

fn compile_ready(p: &Option<String>) -> Option<Regex> {
    p.as_deref()
        .filter(|s| !s.is_empty())
        .and_then(|s| RegexBuilder::new(s).case_insensitive(true).build().ok())
}

/// Appends a line (or replaces the previous one for `\r` progress bars).
/// Returns true when the line matched the ready pattern while starting.
fn push_line(shared: &Mutex<Shared>, ctx: &Ctx, stream: &'static str, text: String, progress: bool) -> bool {
    let (line, ready) = {
        let mut guard = lock(shared);
        let sh = &mut *guard;
        let mut line = LogLine {
            n: SEQ.fetch_add(1, Ordering::Relaxed) + 1,
            t: now_ms(),
            id: sh.cfg.id.clone(),
            s: stream,
            x: text,
            rep: None,
        };
        let replace = sh.last_progress && sh.logs.back().is_some_and(|l| l.s == stream);
        if replace {
            let last = sh.logs.back_mut().unwrap();
            line.rep = Some(last.n);
            *last = line.clone();
        } else {
            sh.logs.push_back(line.clone());
            while sh.logs.len() > LOG_LINES {
                sh.logs.pop_front();
            }
            if let Some(f) = sh.log_file.as_mut() {
                let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
                let entry = format!("{ts} [{stream}] {}\n", ANSI_SGR.replace_all(&line.x, ""));
                let _ = f.write_all(entry.as_bytes());
                sh.log_bytes += entry.len() as u64;
                // Rotate while running too: a server that logs every request runs for days.
                if sh.log_bytes > LOG_FILE_MAX {
                    sh.log_file = None;
                    sh.open_log(&ctx.log_dir);
                }
            }
        }
        sh.last_progress = progress;
        let ready = stream != "sys"
            && sh.rt.state == State::Starting
            && sh.ready_re.as_ref().is_some_and(|r| r.is_match(&line.x));
        (line, ready)
    };
    ctx.send(UiEvent::Log(line));
    ready
}

// ---- service handle & actor ----------------------------------------------

pub enum Msg {
    Start(String),
    Stop(Option<oneshot::Sender<()>>),
    Restart(String),
    Reset,
    Waiting(String),
    Sys(String, &'static str),
    Close,
    Exited(u64, i64),
    Ready(u64),
    Health(u64, Probe),
    Spawned(u64, u32),
    /// A process the runner kept going while Kennel was closed.
    Adopt { key: String, gen: u64, pid: u32, meta: serde_json::Value },
}

#[derive(Clone)]
pub struct ServiceHandle {
    pub shared: Arc<Mutex<Shared>>,
    tx: mpsc::UnboundedSender<Msg>,
}

impl ServiceHandle {
    pub fn send(&self, m: Msg) {
        let _ = self.tx.send(m);
    }
    pub fn id(&self) -> String {
        lock(&self.shared).cfg.id.clone()
    }
    pub fn name(&self) -> String {
        lock(&self.shared).cfg.name.clone()
    }
    pub fn cfg(&self) -> ServiceCfg {
        lock(&self.shared).cfg.clone()
    }
    pub fn state(&self) -> State {
        lock(&self.shared).rt.state
    }
    pub fn is_up(&self) -> bool {
        self.state().is_up()
    }
    /// Running, or the watchdog intends it to be.
    pub fn is_active(&self) -> bool {
        let s = lock(&self.shared);
        s.rt.want || s.rt.pid.is_some()
    }
    pub fn want(&self) -> bool {
        lock(&self.shared).rt.want
    }
    pub fn set_want(&self, w: bool) {
        lock(&self.shared).rt.want = w;
    }
    pub fn snapshot(&self) -> Snapshot {
        lock(&self.shared).snapshot()
    }
}

struct Proc {
    key: String,
    started: Instant,
}

struct Actor {
    shared: Arc<Mutex<Shared>>,
    ctx: Arc<Ctx>,
    tx: mpsc::UnboundedSender<Msg>,
    gen: u64,
    proc: Option<Proc>,
    restart_after_exit: Option<String>,
    backoff_level: i32,
    restart_at: Option<(Instant, String, bool)>,
    health_at: Option<Instant>,
    port_retries: u32,
    ever_started: bool,
    stop_waiters: Vec<oneshot::Sender<()>>,
    /// An unresolved crash/hang has been announced. Suppresses repeat notifications
    /// (a tunnel retrying every minute) until the service has run stably again.
    incident: bool,
    stable_at: Option<Instant>,
}

async fn sleep_opt(at: Option<Instant>) {
    match at {
        Some(t) => tokio::time::sleep_until(t.into()).await,
        None => std::future::pending::<()>().await,
    }
}

impl Actor {
    fn with<R>(&self, f: impl FnOnce(&mut Shared) -> R) -> R {
        f(&mut lock(&self.shared))
    }
    fn id(&self) -> String {
        self.with(|s| s.cfg.id.clone())
    }
    fn state(&self) -> State {
        self.with(|s| s.rt.state)
    }
    fn want(&self) -> bool {
        self.with(|s| s.rt.want)
    }
    fn set_want(&self, w: bool) {
        self.with(|s| s.rt.want = w);
    }
    fn emit(&self) {
        let snap = self.with(|s| s.snapshot());
        self.ctx.send(UiEvent::Service(snap));
    }
    fn set_state(&self, st: State, note: Option<String>) {
        self.with(|s| {
            s.rt.state = st;
            s.rt.note = note;
        });
        self.emit();
    }
    fn sys(&self, msg: impl Into<String>, level: &'static str) {
        let msg = msg.into();
        push_line(&self.shared, &self.ctx, "sys", msg.clone(), false);
        self.ctx.event(Some(&self.id()), level, msg);
    }

    /// Title reads "<service> <what>", e.g. "ComfyUI crashed".
    fn alert(&self, what: &str, body: String) {
        let name = self.with(|s| s.cfg.name.clone());
        self.ctx.send(UiEvent::Alert(Alert { title: format!("{name} {what}"), body }));
    }

    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Msg>) {
        loop {
            let restart = sleep_opt(self.restart_at.as_ref().map(|r| r.0));
            let health = sleep_opt(self.health_at);
            tokio::select! {
                m = rx.recv() => match m {
                    None | Some(Msg::Close) => break,
                    Some(m) => self.handle(m).await,
                },
                _ = restart => {
                    if let Some((_, reason, count)) = self.restart_at.take() {
                        self.with(|s| s.rt.next_start_at = None);
                        if self.want() {
                            if count {
                                self.with(|s| s.rt.restarts += 1);
                            }
                            self.start(reason).await;
                        }
                    }
                }
                _ = health => {
                    self.health_at = None;
                    self.spawn_probe();
                }
                _ = sleep_opt(self.stable_at) => {
                    self.stable_at = None;
                    if self.proc.is_some() && self.incident {
                        self.incident = false;
                        let stable = self.with(|s| s.cfg.watchdog.stable_after_sec).max(5.0);
                        self.alert("recovered", format!("Running normally again for {} after the restart.", secs(stable)));
                    }
                }
            }
        }
        if let Some(p) = &self.proc {
            self.ctx.runner.kill(&p.key);
        }
    }

    async fn handle(&mut self, m: Msg) {
        match m {
            Msg::Start(r) => self.start(r).await,
            Msg::Stop(w) => self.stop(w),
            Msg::Restart(r) => self.restart(r).await,
            Msg::Reset => self.reset(),
            Msg::Waiting(note) => {
                if self.proc.is_none() && self.want() {
                    self.set_state(State::Waiting, Some(note));
                }
            }
            Msg::Sys(m, level) => self.sys(m, level),
            Msg::Exited(gen, code) => self.on_exit(gen, code).await,
            Msg::Ready(gen) => {
                if gen == self.gen && self.proc.is_some() && self.state() == State::Starting {
                    self.mark_ready(Some("ready pattern matched"));
                }
            }
            Msg::Health(gen, p) => self.on_health(gen, p).await,
            Msg::Spawned(gen, pid) => {
                if gen == self.gen && self.proc.is_some() {
                    self.with(|s| s.rt.pid = Some(pid));
                    self.emit();
                }
            }
            Msg::Adopt { key, gen, pid, meta } => self.adopt(key, gen, pid, meta),
            Msg::Close => {}
        }
    }

    async fn start(&mut self, reason: String) {
        // Right after Kennel opens, wait for the runner, and let it hand back a process that kept running.
        let mut ready = self.ctx.runner_ready.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(10), ready.wait_for(|r| *r)).await;
        if self.proc.is_some() || lock(&self.ctx.routes).values().any(|r| Arc::ptr_eq(&r.shared, &self.shared)) {
            return;
        }
        self.restart_at = None;
        self.with(|s| {
            s.rt.next_start_at = None;
            s.rt.want = true;
        });
        if let Some(port) = self.with(|s| s.cfg.effective_port()) {
            let in_use = health::tcp("127.0.0.1", port, Duration::from_millis(800)).await.ok;
            if in_use {
                // Our own previous instance can hold the port for a moment after being killed.
                if self.ever_started && self.port_retries < 20 {
                    self.port_retries += 1;
                    self.restart_at = Some((Instant::now() + Duration::from_millis(500), reason, false));
                    return;
                }
                self.port_retries = 0;
                self.set_want(false);
                self.set_state(State::External, Some(format!("Port {port} is held by a process Kennel didn't start")));
                self.sys(format!("Not started: port {port} is already in use. Is an old batch window still open?"), "warn");
                return;
            }
        }
        self.port_retries = 0;
        self.spawn_child(reason);
    }

    fn ensure_log_file(&self) {
        self.with(|s| {
            if s.log_file.is_none() {
                s.open_log(&self.ctx.log_dir);
            }
        });
    }

    fn spawn_child(&mut self, reason: String) {
        let cfg = self.with(|s| s.cfg.clone());
        let looping = cfg.watchdog.mode == Mode::Loop;
        self.ensure_log_file();
        if !looping || self.with(|s| s.rt.runs) == 0 {
            self.sys(format!("Starting ({reason}): {}", cfg.command), "info");
        }

        let cwd = cfg
            .cwd
            .as_deref()
            .filter(|c| !c.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| self.ctx.home.clone());
        self.gen = GEN.fetch_add(1, Ordering::Relaxed);
        let gen = self.gen;
        let key = format!("{}#{gen}", cfg.id);
        let mut env = serde_json::json!({ "PYTHONUNBUFFERED": "1", "KENNEL_EXE": self.ctx.exe });
        for (k, v) in &cfg.env {
            env[k] = v.clone().into();
        }
        let launch = Launch::of(&cfg);
        let meta = serde_json::json!({ "launch": launch, "started": now_ms() });
        lock(&self.ctx.routes).insert(
            key.clone(),
            Route { shared: self.shared.clone(), tx: self.tx.clone(), gen, out: Splitter::default(), err: Splitter::default() },
        );
        self.proc = Some(Proc { key: key.clone(), started: Instant::now() });
        if !self.ctx.runner.spawn(&key, &cfg.command, &cwd, env, meta) {
            lock(&self.ctx.routes).remove(&key);
            self.sys("Could not start: Kennel's runner isn't available (kennel-runner.exe should sit next to Kennel.exe)", "error");
            let _ = self.tx.send(Msg::Exited(gen, -1));
            return;
        }
        self.ever_started = true;
        if self.incident {
            // Announce recovery only once the restart has stayed up for a while.
            let stable = self.with(|s| s.cfg.watchdog.stable_after_sec).max(5.0);
            self.stable_at = Some(Instant::now() + Duration::from_secs_f64(stable));
        }

        let (has_ready, health_on) = self.with(|s| {
            s.rt.pid = None;
            s.launched = Some(launch);
            s.rt.started_at = Some(now_ms());
            s.rt.ready_at = None;
            s.rt.health = None;
            s.rt.health_fails = 0;
            s.last_progress = false;
            (s.ready_re.is_some(), s.cfg.health.kind != HealthKind::None)
        });
        if has_ready || health_on {
            let note = if has_ready { "Waiting for the ready message" } else { "Waiting for the first health check" };
            self.set_state(State::Starting, Some(note.into()));
        } else {
            self.mark_ready(None);
        }

        if health_on {
            self.health_at = Some(Instant::now() + Duration::from_millis(1500));
        }
    }

    /// Takes over a process that kept running in the runner while Kennel was closed.
    fn adopt(&mut self, key: String, gen: u64, pid: u32, meta: serde_json::Value) {
        if self.proc.is_some() {
            return;
        }
        let started = meta["started"].as_u64().unwrap_or_else(now_ms);
        let launched = serde_json::from_value::<Launch>(meta["launch"].clone()).ok();
        self.gen = gen;
        self.restart_at = None;
        self.with(|s| s.rt.next_start_at = None);
        self.proc = Some(Proc { key, started: Instant::now() - Duration::from_millis(now_ms().saturating_sub(started)) });
        self.ever_started = true;
        self.ensure_log_file();
        let health_on = self.with(|s| {
            s.rt.want = true;
            s.rt.pid = Some(pid);
            s.rt.started_at = Some(started);
            s.launched = launched;
            s.cfg.health.kind != HealthKind::None
        });
        self.sys(format!("Picked up the process that kept running while Kennel was closed (PID {pid})"), "info");
        self.mark_ready(None);
        if health_on {
            self.health_at = Some(Instant::now() + Duration::from_millis(500));
        }
    }

    fn mark_ready(&self, why: Option<&str>) {
        let (looping, runs) = self.with(|s| {
            s.rt.ready_at = Some(now_ms());
            (s.cfg.watchdog.mode == Mode::Loop, s.rt.runs)
        });
        self.set_state(State::Running, looping.then(|| format!("Run {}", runs + 1)));
        if let Some(w) = why {
            self.sys(format!("Ready: {w}"), "info");
        }
    }

    async fn on_exit(&mut self, gen: u64, code: i64) {
        if gen != self.gen {
            return;
        }
        let Some(p) = self.proc.take() else { return };
        let ran = p.started.elapsed();
        drop(p);
        self.health_at = None;
        self.stable_at = None;
        self.with(|s| {
            s.rt.pid = None;
            s.rt.last_exit = Some(LastExit { code, at: now_ms(), ran_ms: ran.as_millis() as u64 });
        });

        if let Some(reason) = self.restart_after_exit.take() {
            self.with(|s| s.rt.restarts += 1);
            self.start(reason).await;
            return;
        }

        if !self.want() {
            if self.state() == State::Failed {
                self.emit();
            } else {
                self.set_state(State::Stopped, None);
            }
            self.sys(format!("Stopped (exit code {code})"), "info");
            for w in self.stop_waiters.drain(..) {
                let _ = w.send(());
            }
            return;
        }

        let w = self.with(|s| s.cfg.watchdog.clone());
        let failed = code != 0;
        if w.mode == Mode::Loop {
            let runs = self.with(|s| {
                s.rt.runs += 1;
                s.rt.runs
            });
            if failed {
                self.sys(format!("Run {runs} exited with code {code}"), "warn");
                if self.register_crash() {
                    return;
                }
            }
            let note = format!("Run {runs} finished · next in {}", secs(w.loop_delay_sec));
            self.schedule(w.loop_delay_sec, State::Idle, note, "loop".into(), false);
        } else if w.mode == Mode::Never || (w.mode == Mode::OnFailure && !failed) {
            self.set_want(false);
            let st = if failed { State::Crashed } else { State::Exited };
            self.set_state(st, Some(format!("Exit code {code}")));
            self.sys(
                format!("Exited with code {code}. The watchdog doesn't restart this service."),
                if failed { "warn" } else { "info" },
            );
            if failed {
                self.alert(
                    "crashed",
                    format!("Exited with code {code} after {}. Its watchdog is off, so Kennel won't restart it.", dur(ran)),
                );
            }
        } else {
            if ran.as_secs_f64() >= w.stable_after_sec {
                self.backoff_level = 0;
            }
            self.sys(format!("Exited with code {code} after {}", dur(ran)), "warn");
            if self.register_crash() {
                return;
            }
            let delay = (w.restart_delay_sec * w.backoff_multiplier.powi(self.backoff_level))
                .min(w.max_delay_sec)
                .max(0.0);
            self.backoff_level += 1;
            self.sys(format!("Restarting in {} (attempt {})", secs(delay), self.backoff_level), "info");
            if !self.incident {
                self.incident = true;
                let plan = if delay < 1.0 {
                    "Restarting it now.".to_string()
                } else {
                    format!("Restarting it in {}.", secs(delay))
                };
                self.alert("crashed", format!("Exited with code {code} after {}. {plan}", dur(ran)));
            }
            self.schedule(delay, State::Backoff, format!("Restarting in {}", secs(delay)), "watchdog restart".into(), true);
        }
    }

    /// Records a crash; returns true when the crash-loop guard trips.
    fn register_crash(&mut self) -> bool {
        let w = self.with(|s| s.cfg.watchdog.clone());
        let now = now_ms();
        let since = now.saturating_sub((w.window_sec * 1000.0) as u64);
        let n = self.with(|s| {
            s.crash_times.retain(|&t| t >= since);
            s.crash_times.push_back(now);
            s.crash_times.len() as u32
        });
        if w.max_restarts > 0 && n >= w.max_restarts {
            let window = secs(w.window_sec);
            self.set_want(false);
            self.set_state(State::Failed, Some(format!("{n} crashes in {window}. The watchdog stopped retrying.")));
            self.sys(format!("Gave up after {n} crashes in {window}. Fix the cause, then reset."), "error");
            self.incident = false;
            self.alert(
                "keeps crashing",
                format!("{n} crashes in {window}, so Kennel stopped restarting it. Open Kennel to check the output, then reset."),
            );
            return true;
        }
        false
    }

    fn schedule(&mut self, delay: f64, st: State, note: String, reason: String, count: bool) {
        let d = Duration::from_secs_f64(delay.max(0.0));
        self.restart_at = Some((Instant::now() + d, reason, count));
        self.with(|s| s.rt.next_start_at = Some(now_ms() + d.as_millis() as u64));
        self.set_state(st, Some(note));
    }

    fn stop(&mut self, waiter: Option<oneshot::Sender<()>>) {
        self.set_want(false);
        self.incident = false;
        self.stable_at = None;
        self.restart_after_exit = None;
        self.restart_at = None;
        self.port_retries = 0;
        self.with(|s| s.rt.next_start_at = None);
        if self.proc.is_none() {
            if self.state() != State::Stopped {
                self.set_state(State::Stopped, None);
            }
            if let Some(w) = waiter {
                let _ = w.send(());
            }
            return;
        }
        if let Some(w) = waiter {
            self.stop_waiters.push(w);
        }
        self.set_state(State::Stopping, None);
        if let Some(p) = &self.proc {
            self.ctx.runner.kill(&p.key);
        }
    }

    async fn restart(&mut self, reason: String) {
        if self.proc.is_none() {
            self.with(|s| s.rt.restarts += 1);
            self.start(reason).await;
            return;
        }
        self.sys(format!("Restarting: {reason}"), "info");
        self.restart_after_exit = Some(reason);
        self.set_want(true);
        self.set_state(State::Stopping, Some("Restarting".into()));
        if let Some(p) = &self.proc {
            self.ctx.runner.kill(&p.key);
        }
    }

    fn reset(&mut self) {
        self.backoff_level = 0;
        self.incident = false;
        self.with(|s| s.crash_times.clear());
        if matches!(self.state(), State::Failed | State::Crashed | State::Exited | State::External) {
            self.set_state(State::Stopped, None);
        } else {
            self.emit();
        }
        self.sys("Crash history cleared", "info");
    }

    fn spawn_probe(&self) {
        // Probe the port the process was started with: an unsaved-to-process port edit isn't live yet.
        let (h, port) = self.with(|s| (s.cfg.health.clone(), s.launched.as_ref().map_or(s.cfg.effective_port(), |l| l.port)));
        if h.kind == HealthKind::None {
            return;
        }
        let tx = self.tx.clone();
        let gen = self.gen;
        spawn(async move {
            let r = health::probe(&h, port).await;
            let _ = tx.send(Msg::Health(gen, r));
        });
    }

    async fn on_health(&mut self, gen: u64, r: Probe) {
        let Some(started) = self.proc.as_ref().map(|p| p.started) else { return };
        if gen != self.gen {
            return;
        }
        let h = self.with(|s| s.cfg.health.clone());
        let in_grace = started.elapsed().as_secs_f64() < h.startup_grace_sec;
        let ok = r.ok;
        let err = r.error.clone().unwrap_or_default();
        let (fails_before, state, has_ready) = self.with(|s| {
            s.rt.health = Some(r);
            (s.rt.health_fails, s.rt.state, s.ready_re.is_some())
        });

        if ok {
            if fails_before >= h.failures_before_restart {
                self.sys("Health check recovered", "info");
                // Only when we didn't restart it ourselves; restarts announce recovery via `stable_at`.
                if self.incident && self.stable_at.is_none() {
                    self.incident = false;
                    self.alert("is responding again", "Health checks are passing again. No action was needed.".into());
                }
            }
            self.with(|s| s.rt.health_fails = 0);
            if state == State::Starting && !has_ready {
                self.mark_ready(Some("health check passed"));
            } else if state == State::Unhealthy {
                self.set_state(State::Running, None);
            } else {
                self.emit();
            }
        } else if !in_grace || state == State::Running {
            let fails = self.with(|s| {
                s.rt.health_fails += 1;
                s.rt.health_fails
            });
            if fails >= h.failures_before_restart {
                let auto_restart = h.restart_on_unhealthy && self.with(|s| s.cfg.watchdog.mode) != Mode::Never;
                if state != State::Unhealthy {
                    self.set_state(State::Unhealthy, Some(format!("{fails} failed health checks: {err}")));
                    self.sys(format!("Health check failing ({err})"), "warn");
                }
                if !self.incident {
                    self.incident = true;
                    if auto_restart {
                        self.alert("stopped responding", format!("{fails} health checks in a row failed ({err}). Restarting it now."));
                    } else {
                        self.alert(
                            "isn't responding",
                            format!("{fails} health checks in a row failed ({err}). Automatic restart is off for this service. Open Kennel to restart it."),
                        );
                    }
                }
                if auto_restart {
                    if self.register_crash() {
                        if let Some(p) = &self.proc {
                            self.ctx.runner.kill(&p.key);
                        }
                        return;
                    }
                    self.restart(format!("health check failed {fails} times")).await;
                    return;
                }
            } else {
                self.emit();
            }
        } else {
            self.emit();
        }
        let next = if self.state() == State::Starting { 2.0 } else { h.interval_sec.max(1.0) };
        self.health_at = Some(Instant::now() + Duration::from_secs_f64(next));
    }
}

/// Cuts process output into lines. A lone \r means a progress bar redrawing its line.
#[derive(Default)]
struct Splitter {
    pending: Vec<u8>,
}

impl Splitter {
    fn feed(&mut self, bytes: &[u8], mut emit: impl FnMut(&[u8], bool)) {
        self.pending.extend_from_slice(bytes);
        let pending = &self.pending;
        let (mut start, mut i) = (0, 0);
        while i < pending.len() {
            match pending[i] {
                b'\n' => {
                    emit(&pending[start..i], false);
                    i += 1;
                    start = i;
                }
                b'\r' => {
                    // \r\n is a normal line end; wait for the next byte to know which it is.
                    let Some(&next) = pending.get(i + 1) else { break };
                    emit(&pending[start..i], next != b'\n');
                    i += if next == b'\n' { 2 } else { 1 };
                    start = i;
                }
                _ => i += 1,
            }
        }
        self.pending.drain(..start);
        if self.pending.len() > MAX_LINE_BYTES {
            emit(&self.pending, false);
            self.pending.clear();
        }
    }

    fn finish(&mut self, mut emit: impl FnMut(&[u8], bool)) {
        if !self.pending.is_empty() {
            emit(&self.pending, false);
            self.pending.clear();
        }
    }
}

fn emit_line(route: &Route, ctx: &Ctx, stream: &'static str, bytes: &[u8], progress: bool) {
    let text = String::from_utf8_lossy(bytes);
    let text = ANSI_NON_SGR.replace_all(&text, "");
    if text.trim().is_empty() {
        return;
    }
    if push_line(&route.shared, ctx, stream, text.into_owned(), progress) {
        let _ = route.tx.send(Msg::Ready(route.gen));
    }
}

// ---- supervisor -------------------------------------------------------------

struct Inner {
    app_name: String,
    groups: Vec<Group>,
    profiles: Vec<Profile>,
    services: Vec<ServiceHandle>,
}

pub struct Supervisor {
    pub ctx: Arc<Ctx>,
    inner: Mutex<Inner>,
    config_path: PathBuf,
    /// Modified time of services.json as Kennel last read or wrote it.
    config_mtime: Mutex<Option<std::time::SystemTime>>,
}

fn same<T: Serialize>(a: &T, b: &T) -> bool {
    serde_json::to_value(a).ok() == serde_json::to_value(b).ok()
}

fn mtime(path: &std::path::Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub app_name: String,
    pub groups: Vec<Group>,
    pub profiles: Vec<Profile>,
    pub services: Vec<Snapshot>,
    pub events: Vec<WatchEvent>,
    pub config_path: String,
}

type BoxFut<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

impl Supervisor {
    pub fn new(paths: &Paths, sink: mpsc::UnboundedSender<UiEvent>) -> Result<Arc<Self>, String> {
        let cfg: Config = config::load(&paths.config)?;
        let ctx = Arc::new(Ctx {
            sink,
            log_dir: paths.logs.clone(),
            home: paths.home.clone(),
            exe: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
            events: Mutex::new(VecDeque::new()),
            notify_crashes: std::sync::atomic::AtomicBool::new(cfg.notify_crashes),
            runner: Runner::default(),
            runner_ready: watch::Sender::new(false),
            routes: Mutex::new(HashMap::new()),
        });
        let mut tidied = false;
        let services = cfg
            .services
            .into_iter()
            .map(|mut c| {
                let before = serde_json::to_string(&c).ok();
                c.normalize();
                tidied |= before != serde_json::to_string(&c).ok();
                spawn_service(c, ctx.clone())
            })
            .collect();
        let sup = Arc::new(Supervisor {
            ctx,
            inner: Mutex::new(Inner { app_name: cfg.app_name, groups: cfg.groups, profiles: cfg.profiles, services }),
            config_path: paths.config.clone(),
            config_mtime: Mutex::new(mtime(&paths.config)),
        });
        let (events, rx) = mpsc::unbounded_channel();
        let (this, home) = (sup.clone(), paths.home.clone());
        spawn(async move { this.ctx.runner.run(home, events).await });
        spawn(sup.clone().dispatch(rx));
        // Persist the tidy-up (ports/links Kennel derives itself) so the file matches what's shown.
        if tidied {
            if let Err(e) = sup.save() {
                sup.ctx.event(None, "warn", format!("Couldn't tidy services.json: {e}"));
            }
        }
        let watcher = sup.clone();
        spawn(async move { watcher.watch_external().await });
        let watcher = sup.clone();
        spawn(async move { watcher.watch_config().await });
        Ok(sup)
    }

    pub fn handles(&self) -> Vec<ServiceHandle> {
        lock(&self.inner).services.clone()
    }

    pub fn get(&self, id: &str) -> Option<ServiceHandle> {
        self.handles().into_iter().find(|h| lock(&h.shared).cfg.id == id)
    }

    pub fn notify_crashes(&self) -> bool {
        self.ctx.notify_crashes.load(Ordering::Relaxed)
    }

    pub fn set_notify_crashes(&self, on: bool) -> Result<(), String> {
        self.check_unchanged()?;
        self.ctx.notify_crashes.store(on, Ordering::Relaxed);
        self.save()
    }

    pub fn profiles(&self) -> Vec<Profile> {
        lock(&self.inner).profiles.clone()
    }

    pub fn overview(&self) -> Overview {
        let inner = lock(&self.inner);
        Overview {
            app_name: inner.app_name.clone(),
            groups: inner.groups.clone(),
            profiles: inner.profiles.clone(),
            services: inner.services.iter().map(|h| h.snapshot()).collect(),
            events: lock(&self.ctx.events).iter().rev().take(300).rev().cloned().collect(),
            config_path: self.config_path.display().to_string(),
        }
    }

    /// (up, total, needing attention)
    pub fn summary(&self) -> (usize, usize, usize) {
        let states: Vec<State> = self.handles().iter().map(|h| h.state()).collect();
        (
            states.iter().filter(|s| s.is_up()).count(),
            states.len(),
            states.iter().filter(|s| s.needs_attention()).count(),
        )
    }

    pub fn merged_logs(&self, n: usize) -> Vec<LogLine> {
        let mut all: Vec<LogLine> = Vec::new();
        for h in self.handles() {
            let s = lock(&h.shared);
            all.extend(s.logs.iter().rev().take(n).cloned());
        }
        all.sort_by_key(|l| l.n);
        let skip = all.len().saturating_sub(n);
        all.split_off(skip)
    }

    fn save(&self) -> Result<(), String> {
        let inner = lock(&self.inner);
        let cfg = Config {
            app_name: inner.app_name.clone(),
            notify_crashes: self.notify_crashes(),
            groups: inner.groups.clone(),
            profiles: inner.profiles.clone(),
            services: inner.services.iter().map(|h| h.cfg()).collect(),
        };
        drop(inner);
        self.check_unchanged()?;
        config::save(&self.config_path, &cfg)?;
        *lock(&self.config_mtime) = mtime(&self.config_path);
        Ok(())
    }

    /// Called before any edit, so a refused save never leaves memory and file disagreeing.
    fn check_unchanged(&self) -> Result<(), String> {
        if mtime(&self.config_path) != *lock(&self.config_mtime) {
            return Err("services.json was just changed outside Kennel and hasn't been loaded yet (if it has an error, Activity says what). This change wasn't saved.".into());
        }
        Ok(())
    }

    pub fn upsert(&self, mut cfg: ServiceCfg, create: bool) -> Result<(), String> {
        cfg.validate()?;
        self.check_unchanged()?;
        cfg.normalize();
        match (self.get(&cfg.id), create) {
            (Some(_), true) => return Err(format!("A service with ID \"{}\" already exists", cfg.id)),
            (None, false) => return Err("That service no longer exists".into()),
            (Some(h), false) => {
                let snap = {
                    let mut s = lock(&h.shared);
                    s.set_cfg(cfg);
                    s.snapshot()
                };
                self.ctx.send(UiEvent::Service(snap));
            }
            (None, true) => {
                let h = spawn_service(cfg, self.ctx.clone());
                self.ctx.send(UiEvent::Service(h.snapshot()));
                lock(&self.inner).services.push(h);
            }
        }
        self.save()
    }

    pub fn groups(&self) -> Vec<Group> {
        lock(&self.inner).groups.clone()
    }

    pub fn create_group(&self, name: &str) -> Result<Group, String> {
        self.check_unchanged()?;
        let name = name.trim();
        if name.is_empty() {
            return Err("A group needs a name".into());
        }
        let group = {
            let mut inner = lock(&self.inner);
            if inner.groups.iter().any(|g| g.name.eq_ignore_ascii_case(name)) {
                return Err("Another group already has that name".into());
            }
            let used: HashSet<String> = inner
                .groups
                .iter()
                .map(|g| g.id.clone())
                .chain(inner.services.iter().map(|h| h.cfg().group))
                .collect();
            let group = Group { id: unique_slug(name, |s| used.contains(s)), name: name.to_string() };
            inner.groups.push(group.clone());
            group
        };
        self.save()?;
        Ok(group)
    }

    pub fn delete_group(&self, id: &str) -> Result<(), String> {
        self.check_unchanged()?;
        if self.handles().iter().any(|h| h.cfg().group == id) {
            return Err("Move its services to another group first".into());
        }
        lock(&self.inner).groups.retain(|g| g.id != id);
        self.save()
    }

    /// Creates (empty `id`) or replaces a stack.
    pub fn save_profile(&self, mut p: Profile) -> Result<(), String> {
        self.check_unchanged()?;
        p.name = p.name.trim().to_string();
        if p.name.is_empty() {
            return Err("A stack needs a name".into());
        }
        let mut seen = HashSet::new();
        p.services.retain(|s| seen.insert(s.clone()));
        if p.services.is_empty() {
            return Err("Pick at least one service".into());
        }
        if let Some(missing) = p.services.iter().find(|s| self.get(s).is_none()) {
            return Err(format!("Unknown service \"{missing}\""));
        }
        p.description = p.description.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        {
            let mut inner = lock(&self.inner);
            if inner.profiles.iter().any(|o| o.id != p.id && o.name.eq_ignore_ascii_case(&p.name)) {
                return Err("Another stack already has that name".into());
            }
            if p.id.is_empty() {
                p.id = unique_slug(&p.name, |s| inner.profiles.iter().any(|o| o.id == s));
                inner.profiles.push(p);
            } else {
                let slot = inner.profiles.iter_mut().find(|o| o.id == p.id).ok_or("That stack no longer exists")?;
                *slot = p;
            }
        }
        self.save()
    }

    pub fn delete_profile(&self, id: &str) -> Result<(), String> {
        self.check_unchanged()?;
        lock(&self.inner).profiles.retain(|p| p.id != id);
        self.save()
    }

    pub fn rename_group(&self, id: &str, name: &str) -> Result<(), String> {
        self.check_unchanged()?;
        let name = name.trim();
        if name.is_empty() {
            return Err("A group needs a name".into());
        }
        {
            let mut inner = lock(&self.inner);
            match inner.groups.iter_mut().find(|g| g.id == id) {
                Some(g) => g.name = name.to_string(),
                // Groups referenced only by a service are implicit; renaming makes them real.
                None => inner.groups.push(Group { id: id.to_string(), name: name.to_string() }),
            }
        }
        self.save()
    }

    pub fn move_service(&self, id: &str, group: &str) -> Result<(), String> {
        self.check_unchanged()?;
        let known = lock(&self.inner).groups.iter().any(|g| g.id == group) || self.handles().iter().any(|h| h.cfg().group == group);
        if !known {
            return Err("That group doesn't exist".into());
        }
        let h = self.get(id).ok_or("No such service")?;
        let snap = {
            let mut s = lock(&h.shared);
            s.cfg.group = group.to_string();
            s.snapshot()
        };
        self.ctx.send(UiEvent::Service(snap));
        self.save()
    }

    pub async fn remove(&self, id: &str) -> Result<(), String> {
        self.check_unchanged()?;
        let h = self.get(id).ok_or("No such service")?;
        let (tx, rx) = oneshot::channel();
        h.send(Msg::Stop(Some(tx)));
        let _ = tokio::time::timeout(Duration::from_secs(10), rx).await;
        h.send(Msg::Close);
        {
            let mut inner = lock(&self.inner);
            inner.services.retain(|s| lock(&s.shared).cfg.id != id);
            for p in &mut inner.profiles {
                p.services.retain(|s| s != id);
            }
            for h in &inner.services {
                lock(&h.shared).cfg.depends_on.retain(|d| d != id);
            }
        }
        self.save()
    }

    pub fn start(self: &Arc<Self>, id: String) {
        let this = self.clone();
        spawn(async move {
            let mut seen = HashSet::new();
            this.start_with_deps(id, &mut seen).await;
        });
    }

    fn start_with_deps<'a>(self: &'a Arc<Self>, id: String, seen: &'a mut HashSet<String>) -> BoxFut<'a> {
        Box::pin(async move {
            if !seen.insert(id.clone()) {
                return;
            }
            let Some(h) = self.get(&id) else { return };
            let deps: Vec<ServiceHandle> = h.cfg().depends_on.iter().filter_map(|d| self.get(d)).collect();
            for d in &deps {
                if !d.is_up() && !d.is_active() {
                    self.start_with_deps(d.id(), seen).await;
                }
            }
            if (h.is_up() && h.state() != State::External) || h.is_active() {
                return;
            }
            let pending = |deps: &[ServiceHandle]| deps.iter().filter(|d| !d.is_up()).map(|d| d.name()).collect::<Vec<_>>();
            let waiting = pending(&deps);
            if !waiting.is_empty() {
                h.set_want(true);
                h.send(Msg::Waiting(format!("Waiting for {}", waiting.join(", "))));
                let deadline = Instant::now() + Duration::from_secs_f64(h.cfg().watchdog.deps_timeout_sec.max(0.0));
                loop {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    if !h.want() {
                        return;
                    }
                    if pending(&deps).is_empty() {
                        break;
                    }
                    if Instant::now() > deadline {
                        h.send(Msg::Sys("Dependencies still not up after the timeout; starting anyway".into(), "warn"));
                        break;
                    }
                }
            }
            h.send(Msg::Start("start".into()));
        })
    }

    pub fn start_profile(self: &Arc<Self>, pid: &str) {
        let Some(p) = self.profiles().into_iter().find(|p| p.id == pid) else { return };
        self.ctx.event(None, "info", format!("Starting stack \"{}\"", p.name));
        for id in p.services {
            self.start(id);
        }
    }

    pub async fn stop_profile(&self, pid: &str) {
        let Some(p) = self.profiles().into_iter().find(|p| p.id == pid) else { return };
        self.ctx.event(None, "info", format!("Stopping stack \"{}\"", p.name));
        let hs: Vec<_> = p.services.iter().filter_map(|id| self.get(id)).collect();
        stop_and_wait(hs).await;
    }

    pub async fn stop_all(&self) {
        stop_and_wait(self.handles()).await;
    }

    pub fn autostart(self: &Arc<Self>) {
        for h in self.handles() {
            if h.cfg().autostart {
                self.start(h.id());
            }
        }
    }

    /// Passes what the runner reports on to the services.
    async fn dispatch(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<Event>) {
        while let Some(ev) = rx.recv().await {
            let ctx = &self.ctx;
            match ev {
                Event::Hello(procs) => {
                    // After a reconnect: anything the runner no longer has is gone (the runner itself
                    // died and its job objects took the processes with it).
                    let gone: Vec<Route> = {
                        let mut routes = lock(&ctx.routes);
                        let keys: Vec<String> = routes.keys().filter(|k| !procs.iter().any(|p| &p.0 == *k)).cloned().collect();
                        keys.iter().filter_map(|k| routes.remove(k)).collect()
                    };
                    if !gone.is_empty() {
                        ctx.event(None, "error", "Kennel's runner stopped unexpectedly and took the running services with it.".into());
                    }
                    for r in gone {
                        let _ = r.tx.send(Msg::Exited(r.gen, -1));
                    }
                    for (key, pid, meta) in procs {
                        if lock(&ctx.routes).contains_key(&key) {
                            continue;
                        }
                        let Some((id, gen)) = key.rsplit_once('#').and_then(|(id, g)| Some((id.to_string(), g.parse::<u64>().ok()?))) else {
                            continue;
                        };
                        let Some(h) = self.get(&id) else {
                            // Its service was deleted while Kennel was closed.
                            ctx.runner.kill(&key);
                            continue;
                        };
                        let route = Route { shared: h.shared.clone(), tx: h.tx.clone(), gen, out: Splitter::default(), err: Splitter::default() };
                        lock(&ctx.routes).insert(key.clone(), route);
                        h.send(Msg::Adopt { key, gen, pid, meta });
                    }
                    ctx.runner_ready.send_replace(true);
                }
                Event::Spawned(key, pid) => {
                    if let Some(r) = lock(&ctx.routes).get(&key) {
                        let _ = r.tx.send(Msg::Spawned(r.gen, pid));
                    }
                }
                Event::Failed(key, error) => {
                    if let Some(r) = lock(&ctx.routes).remove(&key) {
                        let _ = r.tx.send(Msg::Sys(format!("Could not start: {error}"), "error"));
                        let _ = r.tx.send(Msg::Exited(r.gen, -1));
                    }
                }
                Event::Out(key, stream, data) => {
                    let mut routes = lock(&ctx.routes);
                    let Some(r) = routes.get_mut(&key) else { continue };
                    let mut split = std::mem::take(if stream == "err" { &mut r.err } else { &mut r.out });
                    split.feed(data.as_bytes(), |b, progress| emit_line(r, ctx, stream, b, progress));
                    *(if stream == "err" { &mut r.err } else { &mut r.out }) = split;
                }
                Event::Exit(key, code) => {
                    let Some(mut r) = lock(&ctx.routes).remove(&key) else { continue };
                    for (stream, mut split) in [("out", std::mem::take(&mut r.out)), ("err", std::mem::take(&mut r.err))] {
                        split.finish(|b, progress| emit_line(&r, ctx, stream, b, progress));
                    }
                    let _ = r.tx.send(Msg::Exited(r.gen, code));
                }
                // Reconnecting; the next Hello says what survived.
                Event::Lost => {
                    ctx.runner_ready.send_replace(false);
                }
            }
        }
    }

    /// Picks up edits made to services.json by hand or by a script.
    async fn watch_config(self: Arc<Self>) {
        let mut rejected = None;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let now = mtime(&self.config_path);
            if now == *lock(&self.config_mtime) || now == rejected {
                continue;
            }
            // Let the editor finish writing before reading.
            tokio::time::sleep(Duration::from_millis(300)).await;
            match self.reload() {
                Ok(()) => rejected = None,
                Err(e) => {
                    rejected = now;
                    let e = e.replace(&format!("{}: ", self.config_path.display()), "");
                    self.ctx.event(None, "warn", format!("services.json was changed but can't be used, so Kennel keeps the current settings: {e}"));
                }
            }
        }
    }

    /// Applies services.json as it is on disk, as if each change had been made in the app:
    /// new services are added (and started if set to auto-start), removed ones are stopped,
    /// and edited ones take the new settings (a running one shows "Restart to apply").
    pub fn reload(self: &Arc<Self>) -> Result<(), String> {
        let stamp = mtime(&self.config_path);
        let cfg = config::load(&self.config_path)?;
        let mut ids = HashSet::new();
        for c in &cfg.services {
            c.validate().map_err(|e| format!("service \"{}\": {e}", c.id))?;
            if !ids.insert(c.id.as_str()) {
                return Err(format!("two services have the ID \"{}\"", c.id));
            }
        }
        let (mut added, mut changed) = (Vec::new(), 0);
        let (removed, layout_changed) = {
            let mut inner = lock(&self.inner);
            let mut old = std::mem::take(&mut inner.services);
            for mut c in cfg.services {
                c.normalize();
                match old.iter().position(|h| h.id() == c.id) {
                    Some(i) => {
                        let h = old.remove(i);
                        let mut s = lock(&h.shared);
                        if !same(&s.cfg, &c) {
                            s.set_cfg(c);
                            changed += 1;
                            self.ctx.send(UiEvent::Service(s.snapshot()));
                        }
                        drop(s);
                        inner.services.push(h);
                    }
                    None => {
                        let h = spawn_service(c, self.ctx.clone());
                        added.push(h.clone());
                        inner.services.push(h);
                    }
                }
            }
            let layout_changed = inner.app_name != cfg.app_name || !same(&inner.groups, &cfg.groups) || !same(&inner.profiles, &cfg.profiles);
            inner.app_name = cfg.app_name;
            inner.groups = cfg.groups;
            inner.profiles = cfg.profiles;
            (old, layout_changed)
        };
        self.ctx.notify_crashes.store(cfg.notify_crashes, Ordering::Relaxed);
        *lock(&self.config_mtime) = stamp;
        if added.is_empty() && removed.is_empty() && changed == 0 && !layout_changed {
            return Ok(());
        }
        let removed_count = removed.len();
        for h in removed {
            spawn(async move {
                let (tx, rx) = oneshot::channel();
                h.send(Msg::Stop(Some(tx)));
                let _ = tokio::time::timeout(Duration::from_secs(10), rx).await;
                h.send(Msg::Close);
            });
        }
        for h in &added {
            if h.cfg().autostart {
                self.start(h.id());
            }
        }
        let mut what = Vec::new();
        for (n, word) in [(added.len(), "added"), (removed_count, "removed"), (changed, "changed")] {
            if n > 0 {
                what.push(format!("{n} {word}"));
            }
        }
        self.ctx.event(None, "info", format!("Loaded edits to services.json{}", if what.is_empty() { String::new() } else { format!(": {}", what.join(", ")) }));
        self.ctx.send(UiEvent::Reloaded);
        Ok(())
    }

    /// Notice when a port that blocked a start ("running outside Kennel") frees up.
    async fn watch_external(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            for h in self.handles() {
                let (state, port) = {
                    let s = lock(&h.shared);
                    (s.rt.state, s.cfg.effective_port())
                };
                let (State::External, Some(port)) = (state, port) else { continue };
                if !health::tcp("127.0.0.1", port, Duration::from_millis(800)).await.ok {
                    let snap = {
                        let mut s = lock(&h.shared);
                        if s.rt.state != State::External {
                            continue;
                        }
                        s.rt.state = State::Stopped;
                        s.rt.note = Some("The outside process has gone away".into());
                        s.snapshot()
                    };
                    self.ctx.send(UiEvent::Service(snap));
                }
            }
        }
    }
}

async fn stop_and_wait(hs: Vec<ServiceHandle>) {
    let mut waits = Vec::new();
    for h in hs {
        let (tx, rx) = oneshot::channel();
        h.send(Msg::Stop(Some(tx)));
        waits.push(rx);
    }
    for rx in waits {
        let _ = tokio::time::timeout(Duration::from_secs(10), rx).await;
    }
}

fn spawn_service(cfg: ServiceCfg, ctx: Arc<Ctx>) -> ServiceHandle {
    let (tx, rx) = mpsc::unbounded_channel();
    let shared = Arc::new(Mutex::new(Shared::new(cfg)));
    let actor = Actor {
        shared: shared.clone(),
        ctx,
        tx: tx.clone(),
        gen: 0,
        proc: None,
        restart_after_exit: None,
        backoff_level: 0,
        restart_at: None,
        health_at: None,
        port_retries: 0,
        ever_started: false,
        stop_waiters: Vec::new(),
        incident: false,
        stable_at: None,
    };
    spawn(actor.run(rx));
    ServiceHandle { shared, tx }
}

/// "Host Date2Night" → "host-date2night", with -2, -3… appended while `taken`.
fn unique_slug(name: &str, taken: impl Fn(&str) -> bool) -> String {
    let mut base = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            base.push(c);
        } else if !base.ends_with('-') {
            base.push('-');
        }
    }
    let base = match base.trim_matches('-') {
        "" => "item".to_string(),
        b => b.to_string(),
    };
    let mut id = base.clone();
    let mut n = 2;
    while taken(&id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

/// A configured number of seconds, worded like `secs` in ui/app.js.
fn secs(v: f64) -> String {
    let v = v.max(0.0);
    if v < 60.0 {
        let t = format!("{v:.1}");
        return format!("{}s", t.trim_end_matches(".0"));
    }
    let whole = v as u64;
    if v.fract() == 0.0 && whole % 3600 == 0 {
        let h = whole / 3600;
        return format!("{h} hour{}", if h == 1 { "" } else { "s" });
    }
    if v.fract() == 0.0 && whole % 60 == 0 {
        return format!("{} min", whole / 60);
    }
    dur(Duration::from_secs_f64(v))
}

/// An elapsed time, worded like `dur` in ui/app.js.
pub fn dur(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 => format!("{}m {:02}s", s / 60, s % 60),
        3600..=86399 => format!("{}h {:02}m", s / 3600, (s % 3600) / 60),
        _ => format!("{}d {}h", s / 86400, (s % 86400) / 3600),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(name: &str, command: &str, watchdog: serde_json::Value) -> (Arc<Supervisor>, mpsc::UnboundedReceiver<UiEvent>, PathBuf) {
        let home = std::env::temp_dir().join(format!("kennel-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join("config")).unwrap();
        std::fs::create_dir_all(home.join("logs")).unwrap();
        let cfg = serde_json::json!({
            "groups": [{ "id": "t", "name": "Test" }],
            "services": [{ "id": "svc", "name": "Test service", "group": "t", "command": command, "cwd": home, "watchdog": watchdog }]
        });
        let config = home.join("config").join("services.json");
        std::fs::write(&config, cfg.to_string()).unwrap();
        let paths = Paths { config, logs: home.join("logs"), home: home.clone() };
        let (tx, rx) = mpsc::unbounded_channel();
        (Supervisor::new(&paths, tx).unwrap(), rx, home)
    }

    async fn alerts_until(rx: &mut mpsc::UnboundedReceiver<UiEvent>, secs: u64, stop_at: &str) -> Vec<Alert> {
        let mut out = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(secs);
        while let Ok(Some(ev)) = tokio::time::timeout(deadline.saturating_duration_since(Instant::now()), rx.recv()).await {
            if let UiEvent::Alert(a) = ev {
                let done = a.title.ends_with(stop_at);
                out.push(a);
                if done {
                    break;
                }
            }
        }
        out
    }

    #[test]
    fn crash_loop_notifies_once_then_gives_up() {
        tauri::async_runtime::block_on(async {
            let (sup, mut rx, home) = setup(
                "loop",
                "echo boom & exit /b 3",
                serde_json::json!({ "mode": "always", "restartDelaySec": 0.2, "backoffMultiplier": 1, "maxRestarts": 3, "windowSec": 60 }),
            );
            sup.start("svc".into());
            let alerts = alerts_until(&mut rx, 20, "keeps crashing").await;
            let titles: Vec<_> = alerts.iter().map(|a| a.title.as_str()).collect();
            assert_eq!(titles, ["Test service crashed", "Test service keeps crashing"], "{alerts:#?}");
            assert!(alerts[0].body.contains("Exited with code 3") && alerts[0].body.ends_with("Restarting it now."), "{}", alerts[0].body);
            assert!(alerts[1].body.contains("stopped restarting it"), "{}", alerts[1].body);
            let _ = std::fs::remove_dir_all(home);
        });
    }

    #[test]
    fn crash_then_stable_run_notifies_recovery() {
        tauri::async_runtime::block_on(async {
            // First run crashes and leaves a marker; the restart then stays up.
            let (sup, mut rx, home) = setup(
                "recover",
                "if exist ran.flag (ping -n 30 127.0.0.1 >nul) else (echo x>ran.flag & exit /b 1)",
                serde_json::json!({ "mode": "always", "restartDelaySec": 2, "stableAfterSec": 5 }),
            );
            sup.start("svc".into());
            let alerts = alerts_until(&mut rx, 30, "recovered").await;
            let titles: Vec<_> = alerts.iter().map(|a| a.title.as_str()).collect();
            assert_eq!(titles, ["Test service crashed", "Test service recovered"], "{alerts:#?}");
            assert!(alerts[0].body.ends_with("Restarting it in 2s."), "{}", alerts[0].body);
            assert!(alerts[1].body.starts_with("Running normally again for 5s"), "{}", alerts[1].body);
            sup.stop_all().await;
            let _ = std::fs::remove_dir_all(home);
        });
    }
    #[test]
    fn editing_a_service_saves_command_and_port() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("edit", "php -S 0.0.0.0:8002 router.php", serde_json::json!({}));
            // What the settings form sends: the snapshot's config, edited, with cleared fields omitted.
            let mut cfg = serde_json::to_value(&sup.get("svc").unwrap().cfg()).unwrap();
            cfg["command"] = "php -S 0.0.0.0:8085 router.php".into();
            cfg["port"] = 8085.into();
            cfg["dependsOn"] = serde_json::json!([]);
            cfg.as_object_mut().unwrap().remove("url");
            let cfg: ServiceCfg = serde_json::from_value(cfg).unwrap();
            sup.upsert(cfg, false).unwrap();
            let saved = config::load(&home.join("config").join("services.json")).unwrap();
            assert_eq!(saved.services[0].command, "php -S 0.0.0.0:8085 router.php");
                        // 8085 is in the command, so it isn't stored separately; Kennel derives it.
            assert_eq!(saved.services[0].port, None);
            assert_eq!(sup.get("svc").unwrap().cfg().effective_port(), Some(8085));
            let _ = std::fs::remove_dir_all(home);
        });
    }
    #[test]
    fn editing_a_running_command_marks_it_stale_until_restart() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("stale", "ping -n 30 127.0.0.1 >nul", serde_json::json!({}));
            sup.start("svc".into());
            let h = sup.get("svc").unwrap();
            for _ in 0..50 {
                if h.snapshot().rt.pid.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert!(!h.snapshot().rt.stale);
            let mut cfg = h.cfg();
            cfg.command = "ping -n 31 127.0.0.1 >nul".into();
            sup.upsert(cfg, false).unwrap();
            assert!(h.snapshot().rt.stale, "running the old command after an edit");
            sup.stop_all().await;
            assert!(!h.snapshot().rt.stale, "nothing to apply once stopped");
            let _ = std::fs::remove_dir_all(home);
        });
    }

    #[test]
    fn never_overwrites_edits_made_outside_kennel() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("guard", "echo hi", serde_json::json!({}));
            let file = home.join("config").join("services.json");
            std::thread::sleep(Duration::from_millis(50));
            let mut edited: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            edited["profiles"] = serde_json::json!([{ "id": "new", "name": "Added by hand", "services": [] }]);
            std::fs::write(&file, edited.to_string()).unwrap();

            let err = sup.set_notify_crashes(false).unwrap_err();
            assert!(err.contains("changed outside Kennel"), "{err}");
            assert!(std::fs::read_to_string(&file).unwrap().contains("Added by hand"), "hand edit survived");
            assert!(sup.notify_crashes(), "nothing changed in memory either");
            let _ = std::fs::remove_dir_all(home);
        });
    }

    #[test]
    fn services_outlive_the_app_and_are_picked_up_again() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("adopt", "ping -n 60 127.0.0.1", serde_json::json!({ "mode": "always" }));
            sup.start("svc".into());
            let h = sup.get("svc").unwrap();
            let pid = async {
                for _ in 0..50 {
                    if let Some(pid) = h.snapshot().rt.pid {
                        return pid;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                panic!("never got a pid");
            }
            .await;

            // A second app instance on the same home, as after quitting and reopening Kennel.
            let paths = Paths { config: home.join("config").join("services.json"), logs: home.join("logs"), home: home.clone() };
            let (tx, _rx2) = mpsc::unbounded_channel();
            let again = Supervisor::new(&paths, tx).unwrap();
            again.start("svc".into());
            let h2 = again.get("svc").unwrap();
            for _ in 0..50 {
                if h2.snapshot().rt.pid.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert_eq!(h2.snapshot().rt.pid, Some(pid), "the same process, not a second one");
            assert_eq!(h2.state(), State::Running);
            // Longer than any socket timeout: the connection must stay up.
            tokio::time::sleep(Duration::from_secs(7)).await;
            assert_eq!(h2.snapshot().rt.pid, Some(pid), "still the same process");
            assert!(lock(&h2.shared).logs.iter().any(|l| l.x.contains("Reply from 127.0.0.1")), "output keeps flowing");
            again.stop_all().await;
            assert_eq!(h2.state(), State::Stopped);
            let _ = std::fs::remove_dir_all(home);
        });
    }

    #[test]
    fn applies_edits_made_to_the_file() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("reload", "echo hi", serde_json::json!({}));
            let file = home.join("config").join("services.json");
            let read = || serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(&file).unwrap()).unwrap();
            let mut edited = read();
            let mut extra = edited["services"][0].clone();
            extra["id"] = "added".into();
            extra["name"] = "Added by script".into();
            edited["services"].as_array_mut().unwrap().push(extra);
            edited["services"][0]["command"] = "echo changed".into();
            std::fs::write(&file, edited.to_string()).unwrap();
            sup.reload().unwrap();
            assert_eq!(sup.get("added").unwrap().name(), "Added by script");
            assert_eq!(sup.get("svc").unwrap().cfg().command, "echo changed");
            sup.set_notify_crashes(false).unwrap();

            let mut edited = read();
            edited["services"].as_array_mut().unwrap().retain(|s| s["id"] != "added");
            std::fs::write(&file, edited.to_string()).unwrap();
            sup.reload().unwrap();
            assert!(sup.get("added").is_none());

            std::fs::write(&file, "{ not json").unwrap();
            assert!(sup.reload().is_err());
            assert!(sup.get("svc").is_some(), "a broken file leaves the running setup alone");
            let _ = std::fs::remove_dir_all(home);
        });
    }

    #[test]
    fn groups_and_stacks_can_be_managed() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("manage", "echo hi", serde_json::json!({}));
            let gpu = sup.create_group("GPU boxes").unwrap();
            assert!(sup.create_group("gpu BOXES").is_err(), "names are unique, ignoring case");
            assert_eq!(gpu.id, "gpu-boxes");
            assert!(sup.groups().iter().any(|g| g.id == gpu.id));
            assert!(sup.delete_group("t").is_err(), "group t still holds svc");
            sup.delete_group(&gpu.id).unwrap();

            let stack = |id: &str, name: &str, services: &[&str]| config::Profile {
                id: id.into(),
                name: name.into(),
                description: Some("  ".into()),
                services: services.iter().map(|s| s.to_string()).collect(),
            };
            sup.save_profile(stack("", "Host Date2Night", &["svc", "svc"])).unwrap();
            let p = sup.profiles().into_iter().next().unwrap();
            assert_eq!((p.id.as_str(), p.services.len(), p.description.clone()), ("host-date2night", 1, None));
            assert!(sup.save_profile(stack("", "Empty", &[])).is_err());
            assert!(sup.save_profile(stack("", "Ghost", &["nope"])).is_err());
            sup.save_profile(stack("host-date2night", "Renamed", &["svc"])).unwrap();
            assert_eq!(sup.profiles()[0].name, "Renamed");
            sup.delete_profile("host-date2night").unwrap();
            assert!(sup.profiles().is_empty());

            let saved = config::load(&home.join("config").join("services.json")).unwrap();
            assert!(saved.profiles.is_empty() && saved.groups.len() == 1, "every change was written");
            let _ = std::fs::remove_dir_all(home);
        });
    }
    #[test]
    fn log_files_and_buffers_stay_bounded_for_chatty_processes() {
        tauri::async_runtime::block_on(async {
            // ~3,500 lines of ~90 bytes: several times the test cap (64 KB) and over the 3,000-line buffer.
            let (sup, _rx, home) = setup(
                "rotate",
                "for /l %i in (1,1,3500) do @echo request %i GET /js/sync.js?v=20261022 200 padding-padding-padding-padding",
                serde_json::json!({ "mode": "never" }),
            );
            sup.start("svc".into());
            let h = sup.get("svc").unwrap();
            for _ in 0..300 {
                if h.snapshot().rt.last_exit.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert!(h.snapshot().rt.last_exit.is_some(), "process finished");
            let log = home.join("logs").join("svc.log");
            let old = home.join("logs").join("svc.log.1");
            let size = |p: &std::path::Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
            assert!(size(&old) > 0, "rotated at least once");
            assert!(size(&log) <= LOG_FILE_MAX + 512 && size(&old) <= LOG_FILE_MAX + 512, "{} / {}", size(&log), size(&old));
            assert!(lock(&h.shared).logs.len() <= LOG_LINES);
            let _ = std::fs::remove_dir_all(home);
        });
    }
    #[test]
    fn creating_a_service_from_the_new_service_form_saves_it() {
        tauri::async_runtime::block_on(async {
            let (sup, _rx, home) = setup("create", "echo hi", serde_json::json!({}));
            // The shape ui/app.js collectForm sends for a new service (cleared fields omitted).
            let payload = serde_json::json!({
                "id": "seek-encode", "name": "seek&encode", "group": "t",
                "command": "python seek_encode.py --port 8090", "cwd": r"C:\AIdev\seek",
                "dependsOn": [],
                "watchdog": { "mode": "always", "restartDelaySec": 3, "backoffMultiplier": 2, "maxDelaySec": 60, "stableAfterSec": 60,
                              "maxRestarts": 5, "windowSec": 300, "loopDelaySec": 2, "depsTimeoutSec": 180 },
                "health": { "type": "none", "intervalSec": 10, "timeoutMs": 3000, "startupGraceSec": 15, "failuresBeforeRestart": 3, "restartOnUnhealthy": true }
            });
            sup.upsert(serde_json::from_value(payload).unwrap(), true).unwrap();
            let saved = config::load(&home.join("config").join("services.json")).unwrap();
            let s = saved.services.iter().find(|s| s.id == "seek-encode").expect("written to services.json");
            assert_eq!(s.name, "seek&encode");
            assert_eq!(sup.get("seek-encode").unwrap().cfg().effective_port(), Some(8090));
            let _ = std::fs::remove_dir_all(home);
        });
    }
}
