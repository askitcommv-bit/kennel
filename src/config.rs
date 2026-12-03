use serde::{de::DeserializeOwned, Deserialize, Serialize};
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
            interval_sec: 10.0,
            timeout_ms: 3000.0,
            startup_grace_sec: 15.0,
            failures_before_restart: 3,
            restart_on_unhealthy: true,
        }
    }
}

/// The port a command listens on: `--port 4269`, `-p 80`, `0.0.0.0:8000`, `:8188`, `http.server 8800`.
/// SSH tunnels (`ssh`, `ssh.exe`, by path or quoted) are skipped: their `-R 8188:…` is a port on the remote host.
/// Same rule as `detectPort` in ui/app.js; both are checked against tests/port-cases.json.
pub fn detect_port(command: &str) -> Option<u16> {
    use std::sync::LazyLock;
    static SSH: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r#"(?i)^\s*(?:"(?:[^"]*[\\/])?ssh(?:\.exe)?"|(?:[^\s"]*[\\/])?ssh(?:\.exe)?)(?:\s|$)"#).unwrap());
    static FLAG: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"(?i)(?:--port|-port|-p)[=\s]+(\d{2,5})\b").unwrap());
    static HOST: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\*)?:(\d{2,5})(?:[\s/"']|$)"#).unwrap()
    });
    // Python's `http.server [port]` takes the port as a bare argument.
    static HTTP_SERVER: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"\bhttp\.server\s+(\d{2,5})\b").unwrap());
    if SSH.is_match(command) {
        return None;
    }
    let caps = FLAG.captures(command).or_else(|| HOST.captures(command)).or_else(|| HTTP_SERVER.captures(command))?;
    caps[1].parse::<u16>().ok().filter(|&p| p > 0)
}

impl ServiceCfg {
    /// The port in the command; the explicit `port` only for commands that don't show one (a .bat).
    pub fn effective_port(&self) -> Option<u16> {
        detect_port(&self.command).or(self.port.filter(|&p| p > 0))
    }

    /// Drops values Kennel works out by itself, so the config stays minimal and can't contradict itself.
    pub fn normalize(&mut self) {
        // The command decides; a stored port next to one would only be stale (e.g. 8004 vs :8085).
        if detect_port(&self.command).is_some() {
            self.port = None;
        }
        if let Some(p) = self.effective_port() {
            if self.url.as_deref() == Some(format!("http://localhost:{p}").as_str()) {
                self.url = None;
            }
            // A health URL on our own port becomes a path, so a later port change can't strand it.
            if let Some(u) = self.health.url.as_deref() {
                for host in [format!("http://127.0.0.1:{p}"), format!("http://localhost:{p}")] {
                    if let Some(path) = u.strip_prefix(host.as_str()).filter(|r| r.is_empty() || r.starts_with('/')) {
                        self.health.url = Some(if path.is_empty() { "/".into() } else { path.to_string() });
                        break;
                    }
                }
            }
        }
    }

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
    read_json(path)
}

/// Reads any of Kennel's JSON files. A UTF-8 byte-order mark at the start is fine: Windows tools
/// write one (PowerShell 5.1's `Out-File -Encoding utf8`, Notepad's "UTF-8 with BOM"), and JSON
/// parsers don't skip it by themselves.
pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).map_err(|e| format!("{}: {e}", path.display()))
}

/// Writes any of Kennel's JSON files (services.json, support.json, caches).
pub fn save<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    // Write-then-rename so a crash mid-save never leaves a truncated file.
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::detect_port;

    #[test]
    fn reads_files_saved_with_a_byte_order_mark() {
        let dir = std::env::temp_dir().join(format!("kennel-bom-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("services.json");
        // What PowerShell 5.1's Out-File -Encoding utf8 writes.
        std::fs::write(&path, format!("\u{feff}{}", super::DEFAULT_CONFIG)).unwrap();
        let with_bom = super::load(&path).unwrap();
        std::fs::write(&path, super::DEFAULT_CONFIG).unwrap();
        let without = super::load(&path).unwrap();
        assert_eq!(with_bom.services.len(), without.services.len());
        std::fs::write(&path, "\u{feff}{ broken").unwrap();
        assert!(super::load(&path).unwrap_err().contains("services.json"), "errors name the file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_drops_values_kennel_derives() {
        let mut c: super::ServiceCfg = serde_json::from_value(serde_json::json!({
            "id": "c", "name": "ComfyUI", "command": "run.bat", "port": 8188, "url": "http://localhost:8188",
            "health": { "type": "http", "url": "http://127.0.0.1:8188/system_stats" }
        })).unwrap();
        c.normalize();
        assert_eq!(c.port, Some(8188), "port lives in the .bat, so it stays explicit");
        assert_eq!(c.url, None);
        assert_eq!(c.health.url.as_deref(), Some("/system_stats"));

        let mut p: super::ServiceCfg = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "PHP", "command": "php -S 0.0.0.0:8085 router.php", "port": 8085,
            "health": { "type": "http", "url": "http://127.0.0.1:9999/other" }
        })).unwrap();
        p.normalize();
        assert_eq!(p.port, None, "same as the command, so derived");
        assert_eq!(p.effective_port(), Some(8085));
        assert_eq!(p.health.url.as_deref(), Some("http://127.0.0.1:9999/other"), "other ports stay as written");

        // A stale port next to a command that names its own (the objify case) is dropped.
        let mut stale: super::ServiceCfg = serde_json::from_value(serde_json::json!({
            "id": "o", "name": "PHP - objify", "command": "php -S 0.0.0.0:8085 router.php", "port": 8004
        })).unwrap();
        assert_eq!(stale.effective_port(), Some(8085), "the command wins even before tidying");
        stale.normalize();
        assert_eq!(stale.port, None);
    }

    #[test]
    fn detects_ports_like_the_ui() {
        // Shared with tests/port-detection.test.js, which checks the UI's copy of this rule.
        let cases: Vec<(String, Option<u16>)> = serde_json::from_str(include_str!("../tests/port-cases.json")).unwrap();
        for (cmd, want) in &cases {
            assert_eq!(detect_port(cmd), *want, "{cmd}");
        }
    }
}
