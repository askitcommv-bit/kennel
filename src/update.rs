//! Updates from Kennel's GitHub Releases, only with your consent. Kennel looks for a newer release
//! shortly after it starts, then once a day, and also when you bring its window up and the last look
//! is over an hour old: Kennel lives in the tray for days, and opening it is when you'd see the
//! question. Settings can switch that off, and "Check now" is always there. When there is a newer
//! release, Kennel asks; only a yes downloads anything.
//!
//! Installing swaps the files in place. Windows won't overwrite a running .exe, but it will rename
//! one: the running Kennel.exe moves aside to `Kennel.exe.<time>.old`, the new one takes its name,
//! and Kennel restarts from it. kennel-runner.exe gets the same treatment, and only when the release
//! changed it: the running runner carries on from its renamed file, so services keep running, and
//! the new runner is used the next time one starts. Leftover `.old` files go on a later start.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::supervisor::lock;

/// Startup work comes first: no automatic check in Kennel's first seconds.
pub const STARTUP_GRACE: Duration = Duration::from_secs(20);
/// While Kennel runs, it looks at least this often...
pub const RECHECK_DAILY: Duration = Duration::from_secs(24 * 3600);
/// ...and when its window comes up, if it last looked longer ago than this.
pub const RECHECK_ON_OPEN: Duration = Duration::from_secs(3600);

pub const RELEASES_URL: &str = "https://github.com/askitcommv-bit/kennel/releases";
const LATEST_URL: &str = "https://api.github.com/repos/askitcommv-bit/kennel/releases/latest";
const APP_IN_ZIP: &str = "Kennel.exe";
const RUNNER: &str = "kennel-runner.exe";
/// Given to the new Kennel with the old one's process id, so it waits for that one to quit.
pub const AFTER_UPDATE_ARG: &str = "--after-update";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_API_BYTES: usize = 2 * 1024 * 1024;
const MAX_ZIP_BYTES: usize = 200 * 1024 * 1024;
/// Smaller than this can't be a real Kennel or runner build.
const MIN_EXE_BYTES: usize = 64 * 1024;

/// A newer release than this build.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub notes: String,
    /// The release's page on GitHub.
    pub url: String,
    pub size: u64,
    #[serde(skip)]
    asset_url: String,
    /// GitHub's SHA-256 of the zip, when it lists one.
    #[serde(skip)]
    sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub current: &'static str,
    pub auto_check: bool,
    pub available: Option<Release>,
    /// When GitHub last answered (ms since the epoch), 0 if not yet.
    pub checked_at: u64,
    pub releases_url: &'static str,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// "download", "install" or "restart".
    pub phase: &'static str,
    pub done: u64,
    pub total: u64,
}

/// Kept in `config\update.json`, Kennel's own state like support.json.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Prefs {
    auto_check: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { auto_check: true }
    }
}

pub struct Updater {
    prefs_path: PathBuf,
    prefs: Mutex<Prefs>,
    latest: Mutex<Option<Release>>,
    checked_at: AtomicU64,
    /// When the last check started, answered or not (ms since the epoch).
    tried_at: AtomicU64,
    started: Instant,
    installing: AtomicBool,
}

impl Updater {
    pub fn new(home: &Path) -> Self {
        let prefs_path = home.join("config").join("update.json");
        let prefs = std::fs::read_to_string(&prefs_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Updater {
            prefs_path,
            prefs: Mutex::new(prefs),
            latest: Mutex::new(None),
            checked_at: AtomicU64::new(0),
            tried_at: AtomicU64::new(0),
            started: Instant::now(),
            installing: AtomicBool::new(false),
        }
    }

    pub fn status(&self) -> Status {
        Status {
            current: env!("CARGO_PKG_VERSION"),
            auto_check: self.auto_check(),
            available: lock(&self.latest).clone(),
            checked_at: self.checked_at.load(Ordering::Relaxed),
            releases_url: RELEASES_URL,
        }
    }

    pub fn auto_check(&self) -> bool {
        lock(&self.prefs).auto_check
    }

    pub fn set_auto_check(&self, on: bool) -> Result<bool, String> {
        let mut prefs = lock(&self.prefs);
        if prefs.auto_check != on {
            prefs.auto_check = on;
            crate::config::save(&self.prefs_path, &*prefs)?;
        }
        Ok(prefs.auto_check)
    }

    /// The automatic check: only when it's switched on, Kennel is past its first seconds, and the
    /// last attempt is older than `max_age`. Failed attempts count, so an offline PC doesn't ask
    /// GitHub every time the window gets focus. `Some` when there's a newer release.
    pub async fn check_if_due(&self, max_age: Duration) -> Option<Release> {
        let (now, last) = (crate::now_ms(), self.tried_at.load(Ordering::Relaxed));
        if !self.auto_check() || self.started.elapsed() < STARTUP_GRACE || !is_due(last, now, max_age) {
            return None;
        }
        // Two triggers at once (the daily tick and a window focus) make one request.
        if self.tried_at.compare_exchange(last, now, Ordering::SeqCst, Ordering::Relaxed).is_err() {
            return None;
        }
        self.check().await.ok().flatten()
    }

    /// Asks GitHub for the latest release. `Some` when it's newer than this build.
    pub async fn check(&self) -> Result<Option<Release>, String> {
        self.tried_at.store(crate::now_ms(), Ordering::Relaxed);
        let headers = [("Accept", "application/vnd.github+json"), ("X-GitHub-Api-Version", "2022-11-28")];
        let (code, body) = tokio::time::timeout(CHECK_TIMEOUT, crate::http::get(LATEST_URL, &headers, true, MAX_API_BYTES))
            .await
            .map_err(|_| "GitHub didn't answer in time".to_string())??;
        let found = match code {
            200 => parse_release(&body, env!("CARGO_PKG_VERSION"))?,
            404 => None, // nothing published yet
            403 | 429 => return Err("GitHub is limiting requests right now; try again in a while".into()),
            _ => return Err(format!("GitHub answered HTTP {code}")),
        };
        self.checked_at.store(crate::now_ms(), Ordering::Relaxed);
        *lock(&self.latest) = found.clone();
        Ok(found)
    }

    /// Downloads and verifies the release found by [`check`](Self::check), then swaps the files.
    /// Returns the path to start the new Kennel from.
    pub async fn install(&self, mut progress: impl FnMut(Progress) + Send) -> Result<PathBuf, String> {
        let rel = lock(&self.latest).clone().ok_or("There's no update to install; check again first")?;
        if self.installing.swap(true, Ordering::SeqCst) {
            return Err("The update is already being installed".into());
        }
        let result = async {
            let exe = std::env::current_exe().map_err(|e| format!("Can't tell where Kennel is installed: {e}"))?;
            let (code, zip) = crate::http::download(&rel.asset_url, &[("Accept", "application/octet-stream")], MAX_ZIP_BYTES, |done, total| {
                progress(Progress { phase: "download", done: done as u64, total: total.map_or(rel.size, |t| t as u64) })
            })
            .await
            .map_err(|e| format!("Download failed: {e}"))?;
            if code != 200 {
                return Err(format!("Download failed: GitHub answered HTTP {code}"));
            }
            progress(Progress { phase: "install", done: 0, total: 0 });
            let files = unpack(&zip, rel.sha256.as_deref())?;
            let target = exe.clone();
            tokio::task::spawn_blocking(move || apply(&target, &files)).await.map_err(|e| e.to_string())??;
            progress(Progress { phase: "restart", done: 0, total: 0 });
            Ok(exe)
        }
        .await;
        self.installing.store(false, Ordering::SeqCst);
        result
    }
}

/// Whether a check that last started at `last` (0: never) is due again at `now` (both ms since the epoch).
fn is_due(last: u64, now: u64, max_age: Duration) -> bool {
    last == 0 || now.saturating_sub(last) >= max_age.as_millis() as u64
}

struct Files {
    app: Vec<u8>,
    runner: Option<Vec<u8>>,
}

fn version_of(tag: &str) -> Option<(u32, u32, u32)> {
    let t = tag.trim().trim_start_matches(['v', 'V']);
    let mut parts = t.split(['-', '+']).next()?.split('.').map(|p| p.parse::<u32>().ok());
    let v = (parts.next()??, parts.next().flatten().unwrap_or(0), parts.next().flatten().unwrap_or(0));
    Some(v)
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

/// The release, if it's newer than `current` and has a Windows zip (`Kennel-v1.2.3-windows-x64.zip`).
fn parse_release(body: &[u8], current: &str) -> Result<Option<Release>, String> {
    let r: GhRelease = serde_json::from_slice(body).map_err(|e| format!("Unexpected answer from GitHub: {e}"))?;
    let latest = version_of(&r.tag_name).ok_or_else(|| format!("Unexpected release name {}", r.tag_name))?;
    if Some(latest) <= version_of(current) {
        return Ok(None);
    }
    let zip = |a: &&GhAsset| a.name.to_ascii_lowercase().ends_with(".zip");
    let asset = r
        .assets
        .iter()
        .filter(zip)
        .find(|a| a.name.to_ascii_lowercase().contains("windows"))
        .or_else(|| r.assets.iter().find(zip))
        .ok_or_else(|| format!("Kennel {} has no Windows download yet", r.tag_name))?;
    let (major, minor, patch) = latest;
    Ok(Some(Release {
        version: format!("{major}.{minor}.{patch}"),
        notes: r.body.unwrap_or_default().trim().to_string(),
        url: if r.html_url.is_empty() { format!("{RELEASES_URL}/tag/{}", r.tag_name) } else { r.html_url },
        size: asset.size,
        asset_url: asset.browser_download_url.clone(),
        sha256: asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")).map(str::to_ascii_lowercase),
    }))
}

/// Checks the download against GitHub's checksum and takes the two programs out of it.
fn unpack(zip: &[u8], sha256: Option<&str>) -> Result<Files, String> {
    if let Some(want) = sha256 {
        let got: String = Sha256::digest(zip).iter().map(|b| format!("{b:02x}")).collect();
        if got != want {
            return Err("The download doesn't match GitHub's checksum, so Kennel didn't install it".into());
        }
    }
    let exe = |name: &str| -> Result<Option<Vec<u8>>, String> {
        let bytes = crate::unzip::extract(zip, name).map_err(|e| format!("Can't read the download: {e}"))?;
        match bytes {
            Some(b) if b.len() < MIN_EXE_BYTES || !b.starts_with(b"MZ") => Err(format!("{name} in the download isn't a Windows program")),
            other => Ok(other),
        }
    };
    let app = exe(APP_IN_ZIP)?.ok_or("The download has no Kennel.exe")?;
    Ok(Files { app, runner: exe(RUNNER)? })
}

/// Puts the new files in place of `exe` and the runner beside it. The runner goes first: if that
/// fails, nothing has changed yet.
fn apply(exe: &Path, files: &Files) -> Result<(), String> {
    let dir = exe.parent().ok_or("Can't tell where Kennel is installed")?;
    let explain = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::PermissionDenied => {
            format!("Kennel can't write to {}. Download the update from GitHub and replace the files yourself.", dir.display())
        }
        _ => format!("Couldn't replace Kennel's files: {e}"),
    };
    if let Some(runner) = &files.runner {
        let path = dir.join(RUNNER);
        if std::fs::read(&path).ok().as_deref() != Some(runner.as_slice()) {
            replace(&path, runner).map_err(explain)?;
        }
    }
    replace(exe, &files.app).map_err(explain)
}

/// `target` with an added extension, e.g. `Kennel.exe.new`.
fn beside(target: &Path, ext: &str) -> PathBuf {
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(".");
    name.push(ext);
    target.with_file_name(name)
}

/// Replaces `target` with `bytes`, even while it's running (see the module comment).
fn replace(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let new = beside(target, "new");
    std::fs::write(&new, bytes)?;
    let old = if target.exists() {
        let old = beside(target, &format!("{}.old", crate::now_ms()));
        if let Err(e) = std::fs::rename(target, &old) {
            let _ = std::fs::remove_file(&new);
            return Err(e);
        }
        Some(old)
    } else {
        None
    };
    if let Err(e) = std::fs::rename(&new, target) {
        if let Some(old) = &old {
            let _ = std::fs::rename(old, target);
        }
        let _ = std::fs::remove_file(&new);
        return Err(e);
    }
    if let Some(old) = old {
        // Works when it wasn't running; otherwise a later start tidies it up.
        let _ = std::fs::remove_file(old);
    }
    Ok(())
}

/// Removes what earlier updates left beside Kennel: the `.old` files of programs that were running
/// then, and the `.new` file of an update that was cut short. Files still in use stay for next time.
pub fn clean_leftovers() {
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(dir) = exe.parent() else { return };
    clean_dir(dir, &exe.file_name().unwrap_or_default().to_string_lossy());
}

fn clean_dir(dir: &Path, app_name: &str) {
    let prefixes = [format!("{}.", app_name.to_ascii_lowercase()), format!("{RUNNER}.")];
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if prefixes.iter().any(|p| name.starts_with(p.as_str())) && (name.ends_with(".old") || name.ends_with(".new")) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Starts the new Kennel, telling it to wait until this one has quit (single-instance would
/// otherwise just hand it back to us).
pub fn start_new(exe: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let start = |flags| std::process::Command::new(exe).arg(AFTER_UPDATE_ARG).arg(std::process::id().to_string()).creation_flags(flags).spawn();
    start(CREATE_BREAKAWAY_FROM_JOB).or_else(|_| start(0)).map(|_| ()).map_err(|e| format!("Couldn't start the new Kennel: {e}"))
}

/// In the new Kennel: true if it was started by an update, after waiting (up to 20 s) for the
/// previous Kennel to quit.
pub fn wait_for_previous(args: &[String]) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    let Some(i) = args.iter().position(|a| a == AFTER_UPDATE_ARG) else { return false };
    if let Some(pid) = args.get(i + 1).and_then(|p| p.parse::<u32>().ok()) {
        // SAFETY: plain Win32 calls on a handle we own and close.
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !h.is_null() {
                WaitForSingleObject(h, 20_000);
                CloseHandle(h);
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const RELEASE: &str = r#"{
      "tag_name": "v0.4.0", "html_url": "https://github.com/askitcommv-bit/kennel/releases/tag/v0.4.0",
      "body": "  ## In this release\n- Updates from inside Kennel  ",
      "assets": [
        { "name": "notes.txt", "browser_download_url": "https://example.com/notes.txt", "size": 10 },
        { "name": "Kennel-v0.4.0-windows-x64.zip", "size": 4328166,
          "browser_download_url": "https://github.com/askitcommv-bit/kennel/releases/download/v0.4.0/Kennel-v0.4.0-windows-x64.zip",
          "digest": "sha256:E59FCEE0bb6c72c31d08c6beaf91e69d11e795c1287000aee4a6e47d352e33e2" }
      ]
    }"#;

    #[test]
    fn reads_github_releases() {
        let r = parse_release(RELEASE.as_bytes(), "0.3.0").unwrap().unwrap();
        assert_eq!((r.version.as_str(), r.size), ("0.4.0", 4328166));
        assert_eq!(r.notes, "## In this release\n- Updates from inside Kennel");
        assert!(r.asset_url.ends_with("Kennel-v0.4.0-windows-x64.zip"));
        assert_eq!(r.sha256.as_deref(), Some("e59fcee0bb6c72c31d08c6beaf91e69d11e795c1287000aee4a6e47d352e33e2"));

        assert_eq!(parse_release(RELEASE.as_bytes(), "0.4.0").unwrap(), None, "same version");
        assert_eq!(parse_release(RELEASE.as_bytes(), "0.10.0").unwrap(), None, "older release");
        assert!(parse_release(br#"{"tag_name": "v9.0.0", "assets": []}"#, "0.3.0").is_err(), "no download");
        assert!(parse_release(b"{}", "0.3.0").is_err());
    }

    #[test]
    fn checks_again_only_when_due() {
        let hour = 3_600_000;
        assert!(is_due(0, 5, RECHECK_ON_OPEN), "never checked");
        assert!(!is_due(10 * hour, 10 * hour + hour / 2, RECHECK_ON_OPEN), "half an hour ago");
        assert!(is_due(10 * hour, 11 * hour, RECHECK_ON_OPEN));
        assert!(!is_due(10 * hour, 20 * hour, RECHECK_DAILY));
        assert!(is_due(10 * hour, 34 * hour, RECHECK_DAILY));
        assert!(!is_due(10 * hour, 9 * hour, RECHECK_ON_OPEN), "clock set back");
    }

    #[test]
    fn compares_versions() {
        assert_eq!(version_of("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(version_of("V0.4"), Some((0, 4, 0)));
        assert_eq!(version_of("1.2.3-beta+5"), Some((1, 2, 3)));
        assert_eq!(version_of("nightly"), None);
        assert!(version_of("0.10.0") > version_of("0.9.9"));
    }

    fn fake_exe(tag: &str) -> Vec<u8> {
        let mut b = b"MZ".to_vec();
        b.resize(MIN_EXE_BYTES, b'.');
        b.extend(tag.as_bytes());
        b
    }

    #[test]
    fn unpacks_only_a_verified_download() {
        let (app, runner) = (fake_exe("app"), fake_exe("runner"));
        let zip = crate::unzip::tests::zip_of(&[("Kennel.exe", &app, true), ("kennel-runner.exe", &runner, true)]);
        let sum: String = Sha256::digest(&zip).iter().map(|b| format!("{b:02x}")).collect();
        let files = unpack(&zip, Some(&sum)).unwrap();
        assert_eq!((files.app, files.runner), (app.clone(), Some(runner)));
        assert!(unpack(&zip, Some(&"0".repeat(64))).is_err(), "checksum mismatch");
        assert!(unpack(&crate::unzip::tests::zip_of(&[("Kennel.exe", b"MZtiny", false)]), None).is_err(), "not a program");
        assert!(unpack(&crate::unzip::tests::zip_of(&[("readme.txt", b"hi", false)]), None).is_err(), "no Kennel.exe");
        assert!(unpack(&crate::unzip::tests::zip_of(&[("Kennel.exe", &app, false)]), None).unwrap().runner.is_none());
    }

    #[test]
    fn swaps_files_in_place_and_tidies_up() {
        let dir = std::env::temp_dir().join(format!("kennel-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("Kennel.exe");
        std::fs::write(&exe, b"old app").unwrap();
        std::fs::write(dir.join(RUNNER), b"old runner").unwrap();

        apply(&exe, &Files { app: b"new app".to_vec(), runner: Some(b"new runner".to_vec()) }).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new app");
        assert_eq!(std::fs::read(dir.join(RUNNER)).unwrap(), b"new runner");

        // An unchanged runner is left alone; a runner that was missing is put in place.
        let before = std::fs::metadata(dir.join(RUNNER)).unwrap().modified().unwrap();
        apply(&exe, &Files { app: b"newer app".to_vec(), runner: Some(b"new runner".to_vec()) }).unwrap();
        assert_eq!(std::fs::metadata(dir.join(RUNNER)).unwrap().modified().unwrap(), before);
        std::fs::remove_file(dir.join(RUNNER)).unwrap();
        apply(&exe, &Files { app: b"newer app".to_vec(), runner: Some(b"runner".to_vec()) }).unwrap();
        assert_eq!(std::fs::read(dir.join(RUNNER)).unwrap(), b"runner");

        // Nothing was running here, so nothing was left behind; leftovers from a real update go on the next start.
        let names = |d: &Path| { let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect(); v.sort(); v };
        assert_eq!(names(&dir), ["Kennel.exe", RUNNER]);
        std::fs::write(dir.join("Kennel.exe.1733.old"), b"x").unwrap();
        std::fs::write(dir.join("kennel-runner.exe.1733.old"), b"x").unwrap();
        std::fs::write(dir.join("Kennel.exe.new"), b"x").unwrap();
        std::fs::write(dir.join("notes.old"), b"keep").unwrap();
        clean_dir(&dir, "Kennel.exe");
        assert_eq!(names(&dir), ["Kennel.exe", RUNNER, "notes.old"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Needs internet. Run with: cargo test --release -- --ignored
    #[test]
    #[ignore]
    fn reads_the_live_latest_release() {
        // Against 0.0.0 the latest release is always newer, so this checks its zip is found.
        let body = tauri::async_runtime::block_on(crate::http::get(LATEST_URL, &[("Accept", "application/vnd.github+json")], true, MAX_API_BYTES)).unwrap().1;
        let r = parse_release(&body, "0.0.0").unwrap().unwrap();
        assert!(r.asset_url.starts_with("https://") && r.sha256.is_some(), "{r:?}");

        // The whole way short of replacing files: GitHub's redirect, the checksum, both programs in the zip.
        let mut seen = 0;
        let (code, zip) = tauri::async_runtime::block_on(crate::http::download(&r.asset_url, &[], MAX_ZIP_BYTES, |done, _| seen = done)).unwrap();
        assert_eq!((code, seen, zip.len() as u64), (200, zip.len(), r.size));
        let files = unpack(&zip, r.sha256.as_deref()).unwrap();
        assert!(files.runner.is_some(), "the release zip has kennel-runner.exe too");
    }
}
