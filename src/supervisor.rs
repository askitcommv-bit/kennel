//! Process supervision. Each service is an actor task that owns its child process,
//! restart/health timers and crash history; everything else talks to it through `Msg`.
//! Readers (UI, commands) only take short locks on the `Shared` snapshot.

use crate::config::{self, Config, Group, HealthKind, Mode, Paths, Profile, ServiceCfg};
use crate::health::{self, Probe};
use crate::job::Job;
use crate::{now_ms, spawn};
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::future::Future;
use std::io::{LineWriter, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{mpsc, oneshot};

const LOG_LINES: usize = 3000;
const LOG_FILE_MAX: u64 = 5 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 64 * 1024;
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static SEQ: AtomicU64 = AtomicU64::new(0);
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
}

pub struct Ctx {
    sink: mpsc::UnboundedSender<UiEvent>,
    log_dir: PathBuf,
    home: PathBuf,
    exe: String,
    events: Mutex<VecDeque<WatchEvent>>,
    pub notify_crashes: std::sync::atomic::AtomicBool,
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

pub struct Shared {
    pub cfg: ServiceCfg,
    pub rt: Runtime,
    pub logs: VecDeque<LogLine>,
    crash_times: VecDeque<u64>,
    last_progress: bool,
    ready_re: Option<Regex>,
    log_file: Option<LineWriter<File>>,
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
        }
    }

    fn set_cfg(&mut self, cfg: ServiceCfg) {
        self.ready_re = compile_ready(&cfg.ready_pattern);
        self.cfg = cfg;
    }

    pub fn snapshot(&self) -> Snapshot {
        let mut rt = self.rt.clone();
        let since = now_ms().saturating_sub((self.cfg.watchdog.window_sec * 1000.0) as u64);
        rt.recent_crashes = self.crash_times.iter().filter(|&&t| t >= since).count() as u32;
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
        let mut sh = lock(shared);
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
                let _ = writeln!(f, "{ts} [{stream}] {}", ANSI_SGR.replace_all(&line.x, ""));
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
    pid: u32,
    job: Option<Job>,
    started: Instant,
}

fn kill(p: &Proc) {
    if let Some(j) = &p.job {
        j.terminate();
    } else if p.pid != 0 {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &p.pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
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
                        let stable = self.with(|s| s.cfg.watchdog.stable_after_sec);
                        self.alert("recovered", format!("Running normally again for {} after the restart.", secs(stable)));
                    }
                }
            }
        }
        if let Some(p) = &self.proc {
            kill(p);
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
            Msg::Close => {}
        }
    }

    async fn start(&mut self, reason: String) {
        if self.proc.is_some() {
            return;
        }
        self.restart_at = None;
        self.with(|s| {
            s.rt.next_start_at = None;
            s.rt.want = true;
        });
        if let Some(port) = self.with(|s| s.cfg.port) {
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
            if s.log_file.is_some() {
                return;
            }
            let path = self.ctx.log_dir.join(format!("{}.log", s.cfg.id));
            if std::fs::metadata(&path).map(|m| m.len() > LOG_FILE_MAX).unwrap_or(false) {
                let _ = std::fs::rename(&path, path.with_extension("log.1"));
            }
            s.log_file = OpenOptions::new().create(true).append(true).open(&path).ok().map(LineWriter::new);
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
        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.raw_arg(format!("/d /s /c \"{}\"", cfg.command))
            .current_dir(&cwd)
            .env("PYTHONUNBUFFERED", "1")
            .env("KENNEL_EXE", &self.ctx.exe)
            .envs(&cfg.env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);

        self.gen += 1;
        let gen = self.gen;
        let mut child = match tokio::process::Command::from(cmd).spawn() {
            Ok(c) => c,
            Err(e) => {
                self.sys(format!("Could not start: {e} (working directory {})", cwd.display()), "error");
                self.proc = Some(Proc { pid: 0, job: None, started: Instant::now() });
                let _ = self.tx.send(Msg::Exited(gen, -1));
                return;
            }
        };
        let pid = child.id().unwrap_or(0);
        let job = Job::new().filter(|j| child.raw_handle().is_some_and(|h| j.assign(h)));
        if job.is_none() {
            self.sys("Could not attach a job object; stops will fall back to taskkill", "warn");
        }
        self.proc = Some(Proc { pid, job, started: Instant::now() });
        self.ever_started = true;
        if self.incident {
            // Announce recovery only once the restart has stayed up for a while.
            let stable = self.with(|s| s.cfg.watchdog.stable_after_sec).max(5.0);
            self.stable_at = Some(Instant::now() + Duration::from_secs_f64(stable));
        }

        let (has_ready, health_on) = self.with(|s| {
            s.rt.pid = Some(pid);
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

        let readers: Vec<_> = [
            child.stdout.take().map(|o| spawn(read_stream(o, "out", self.shared.clone(), self.ctx.clone(), self.tx.clone(), gen))),
            child.stderr.take().map(|e| spawn(read_stream(e, "err", self.shared.clone(), self.ctx.clone(), self.tx.clone(), gen))),
        ]
        .into_iter()
        .flatten()
        .collect();
        let tx = self.tx.clone();
        spawn(async move {
            let code = match child.wait().await {
                Ok(s) => s.code().map(i64::from).unwrap_or(-1),
                Err(_) => -1,
            };
            // Let the readers drain, but don't wait on a grandchild that kept the pipe open.
            for r in readers {
                let _ = tokio::time::timeout(Duration::from_secs(1), r).await;
            }
            let _ = tx.send(Msg::Exited(gen, code));
        });

        if health_on {
            self.health_at = Some(Instant::now() + Duration::from_millis(1500));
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
        drop(p); // closes the job: anything the command left behind dies with it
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
        if w.max_restarts > 0 && n > w.max_restarts {
            let window = dur(Duration::from_secs_f64(w.window_sec));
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
            kill(p);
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
            kill(p);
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
        let (h, port) = self.with(|s| (s.cfg.health.clone(), s.cfg.port));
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
                if state != State::Unhealthy {
                    self.set_state(State::Unhealthy, Some(format!("{fails} failed health checks: {err}")));
                    self.sys(format!("Health check failing ({err})"), "warn");
                }
                if !self.incident {
                    self.incident = true;
                    if h.restart_on_unhealthy {
                        self.alert("stopped responding", format!("{fails} health checks in a row failed ({err}). Restarting it now."));
                    } else {
                        self.alert(
                            "isn't responding",
                            format!("{fails} health checks in a row failed ({err}). Automatic restart is off for this service. Open Kennel to restart it."),
                        );
                    }
                }
                if h.restart_on_unhealthy {
                    if self.register_crash() {
                        if let Some(p) = &self.proc {
                            kill(p);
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

async fn read_stream<R: AsyncRead + Unpin>(
    mut r: R,
    stream: &'static str,
    shared: Arc<Mutex<Shared>>,
    ctx: Arc<Ctx>,
    tx: mpsc::UnboundedSender<Msg>,
    gen: u64,
) {
    let emit = |bytes: &[u8], progress: bool| {
        let text = String::from_utf8_lossy(bytes);
        let text = ANSI_NON_SGR.replace_all(&text, "");
        if text.trim().is_empty() {
            return;
        }
        if push_line(&shared, &ctx, stream, text.into_owned(), progress) {
            let _ = tx.send(Msg::Ready(gen));
        }
    };
    let mut buf = vec![0u8; 16 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        pending.extend_from_slice(&buf[..n]);
        let (mut start, mut i) = (0, 0);
        while i < pending.len() {
            match pending[i] {
                b'\n' => {
                    emit(&pending[start..i], false);
                    i += 1;
                    start = i;
                }
                b'\r' => {
                    // A lone \r means a progress bar redrawing its line; \r\n is a normal line end.
                    let Some(&next) = pending.get(i + 1) else { break };
                    emit(&pending[start..i], next != b'\n');
                    i += if next == b'\n' { 2 } else { 1 };
                    start = i;
                }
                _ => i += 1,
            }
        }
        pending.drain(..start);
        if pending.len() > MAX_LINE_BYTES {
            emit(&pending, false);
            pending.clear();
        }
    }
    if !pending.is_empty() {
        emit(&pending, false);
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
        });
        let services = cfg.services.into_iter().map(|c| spawn_service(c, ctx.clone())).collect();
        let sup = Arc::new(Supervisor {
            ctx,
            inner: Mutex::new(Inner { app_name: cfg.app_name, groups: cfg.groups, profiles: cfg.profiles, services }),
            config_path: paths.config.clone(),
        });
        let watcher = sup.clone();
        spawn(async move { watcher.watch_external().await });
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
        config::save(&self.config_path, &cfg)
    }

    pub fn upsert(&self, cfg: ServiceCfg, create: bool) -> Result<(), String> {
        cfg.validate()?;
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

    pub fn rename_group(&self, id: &str, name: &str) -> Result<(), String> {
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
        if !lock(&self.inner).groups.iter().any(|g| g.id == group) {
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
            if h.is_up() || h.is_active() {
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

    /// Notice when a port that blocked a start ("running outside Kennel") frees up.
    async fn watch_external(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            for h in self.handles() {
                let (state, port) = {
                    let s = lock(&h.shared);
                    (s.rt.state, s.cfg.port)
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

fn secs(s: f64) -> String {
    if s < 10.0 && s.fract() != 0.0 {
        format!("{s:.1}s")
    } else {
        dur(Duration::from_secs_f64(s.max(0.0)))
    }
}

pub fn dur(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0..=59 => format!("{s}s"),
        60..=3599 if s % 60 == 0 => format!("{} min", s / 60),
        60..=3599 => format!("{}m {:02}s", s / 60, s % 60),
        _ => format!("{}h {:02}m", s / 3600, (s % 3600) / 60),
    }
}
