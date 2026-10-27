use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const DEFAULT_CONFIG: &str = include_str!("../config/services.json");

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default = "default_app_name")]
    pub app_name: String,
    /// Windows notifications for crashes, hangs, give-ups and recoveries.
    #[serde(default = "yes")]
    pub notify_crashes: bool,
    #[serde(default)]
    pub groups: Vec<Group>,
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default)]
    pub services: Vec<ServiceCfg>,
}

fn default_app_name() -> String {
    "Kennel".into()
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Group {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub services: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceCfg {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub autostart: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub watchdog: Watchdog,
    #[serde(default)]
    pub health: Health,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    /// Restart whenever it exits (servers, tunnels).
    Always,
    /// Restart only on a non-zero exit code.
    OnFailure,
    /// Re-run after every exit (queue workers).
    Loop,
    /// Run once and report.
    Never,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Watchdog {
    pub mode: Mode,
    pub restart_delay_sec: f64,
    pub backoff_multiplier: f64,
    pub max_delay_sec: f64,
    /// A run this long resets the backoff.
    pub stable_after_sec: f64,
    /// Crash-loop guard: give up after this many crashes within `window_sec` (0 = never).
    pub max_restarts: u32,
    pub window_sec: f64,
    pub loop_delay_sec: f64,
    pub deps_timeout_sec: f64,
}

impl Default for Watchdog {
    fn default() -> Self {
        Self {
            mode: Mode::Always,
            restart_delay_sec: 3.0,
            backoff_multiplier: 2.0,
            max_delay_sec: 60.0,
            stable_after_sec: 60.0,
            max_restarts: 5,
            window_sec: 300.0,
            loop_delay_sec: 2.0,
            deps_timeout_sec: 180.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum HealthKind {
    None,
    Tcp,
    Http,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Health {
    #[serde(rename = "type")]
    pub kind: HealthKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub interval_sec: f64,
    pub timeout_ms: f64,
    /// Failures during this window after start don't count.
    pub startup_grace_sec: f64,
    pub failures_before_restart: u32,
    pub restart_on_unhealthy: bool,
}

impl Default for Health {
    fn default() -> Self {
        Self {
            kind: HealthKind::None,
            url: None,
            port: None,
            interval_sec: 10.0,
            timeout_ms: 3000.0,
            startup_grace_sec: 15.0,
            failures_before_restart: 3,
            restart_on_unhealthy: true,
        }
    }
}

impl ServiceCfg {
    pub fn validate(&self) -> Result<(), String> {
        let id_ok = !self.id.is_empty()
            && self.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if !id_ok {
            return Err("ID may only contain letters, digits, - and _".into());
        }
        if self.name.trim().is_empty() {
            return Err("Name is required".into());
        }
        if self.command.trim().is_empty() {
            return Err("Command is required".into());
        }
        if let Some(p) = &self.ready_pattern {
            regex::Regex::new(p).map_err(|e| format!("Ready pattern is not a valid regex: {e}"))?;
        }
        if self.health.kind == HealthKind::Http && self.health.url.as_deref().unwrap_or("").is_empty() {
            return Err("HTTP health check needs a URL".into());
        }
        Ok(())
    }
}

/// Where config and logs live. Portable when a `config` folder sits next to the exe,
/// otherwise `%APPDATA%\Kennel`. `KENNEL_HOME` overrides both.
pub struct Paths {
    pub config: PathBuf,
    pub logs: PathBuf,
    pub home: PathBuf,
}

impl Paths {
    pub fn resolve() -> std::io::Result<Paths> {
        let exe_dir = std::env::current_exe()?.parent().map(Path::to_path_buf).unwrap_or_default();
        let home = if let Ok(h) = std::env::var("KENNEL_HOME") {
            PathBuf::from(h)
        } else if exe_dir.join("config").join("services.json").exists() {
            exe_dir
        } else {
            PathBuf::from(std::env::var("APPDATA").unwrap_or_else(|_| ".".into())).join("Kennel")
        };
        let config = home.join("config").join("services.json");
        if !config.exists() {
            std::fs::create_dir_all(config.parent().unwrap())?;
            std::fs::write(&config, DEFAULT_CONFIG)?;
        }
        let logs = home.join("logs");
        std::fs::create_dir_all(&logs)?;
        Ok(Paths { config, logs, home })
    }
}

pub fn load(path: &Path) -> Result<Config, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn save(path: &Path, cfg: &Config) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    // Write-then-rename so a crash mid-save never leaves a truncated config.
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}
