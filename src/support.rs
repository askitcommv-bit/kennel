//! Kennel is free, with no ads and no tracking. This is the "support Kennel" side: the one-time
//! welcome card (shown until it's dismissed once) and the supporters wall from askit.fun.
//!
//! The only network request is the supporters wall, made when the support panel is opened.
//! Its last good answer is cached, so the panel still shows supporters offline, and any failure
//! (offline, page not live yet, a server error) leaves the cache as it was.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const SUPPORT_URL: &str = "https://askit.fun/kennel/support/";
const SHOUTOUTS_URL: &str = "https://askit.fun/api/kennel-shoutouts.php";
/// Only needed if the askit.fun admin protects Kennel's shout-outs API with a key; set it when
/// building (`KENNEL_SHOUTOUTS_API_KEY`). Without one the public API is used.
const API_KEY: Option<&str> = option_env!("KENNEL_SHOUTOUTS_API_KEY");
const TIMEOUT: Duration = Duration::from_secs(8);
const MAX_BYTES: usize = 2 * 1024 * 1024;

/// Kept in `config\support.json`, apart from services.json: it's Kennel's own state, not part of
/// the service setup people edit and script.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct State {
    prompt_seen: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Wall {
    pub total: u32,
    pub shoutouts: Vec<Shoutout>,
    /// When this list came from askit.fun (ms since the epoch).
    pub fetched_at: u64,
}

/// One supporter. Reads both the API's snake_case and the cache's camelCase.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Shoutout {
    pub name: String,
    pub message: String,
    /// "single" or "recurring".
    pub frequency: String,
    #[serde(alias = "frequency_label")]
    pub frequency_label: String,
    pub amount: Option<f64>,
    pub currency: String,
    pub date: String,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ApiResponse {
    success: bool,
    total: Option<u32>,
    shoutouts: Vec<Shoutout>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub url: &'static str,
    pub show_prompt: bool,
    /// The cached wall, shown straight away while a fresh one loads.
    pub wall: Option<Wall>,
}

pub struct Support {
    state_path: PathBuf,
    cache_path: PathBuf,
    state: Mutex<State>,
}

impl Support {
    pub fn new(home: &Path) -> Self {
        let state_path = home.join("config").join("support.json");
        let state = std::fs::read_to_string(&state_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Support { state_path, cache_path: home.join("cache").join("supporters.json"), state: Mutex::new(state) }
    }

    pub fn info(&self) -> Info {
        Info { url: SUPPORT_URL, show_prompt: !crate::supervisor::lock(&self.state).prompt_seen, wall: self.cached() }
    }

    /// However the welcome card was closed, it doesn't come back.
    pub fn dismiss_prompt(&self) -> Result<(), String> {
        let mut state = crate::supervisor::lock(&self.state);
        if state.prompt_seen {
            return Ok(());
        }
        state.prompt_seen = true;
        crate::config::save(&self.state_path, &*state)
    }

    fn cached(&self) -> Option<Wall> {
        std::fs::read_to_string(&self.cache_path).ok().and_then(|t| serde_json::from_str(&t).ok())
    }

    /// Fetches the wall and caches it. An error leaves the cache untouched; the UI ignores it.
    pub async fn refresh(&self) -> Result<Wall, String> {
        let wall = fetch(SHOUTOUTS_URL).await?;
        if let Some(dir) = self.cache_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = crate::config::save(&self.cache_path, &wall);
        Ok(wall)
    }
}

async fn fetch(url: &str) -> Result<Wall, String> {
    let mut headers = vec![("Accept", "application/json")];
    if let Some(key) = API_KEY.filter(|k| !k.is_empty()) {
        headers.push(("X-API-Key", key));
    }
    let (code, body) = tokio::time::timeout(TIMEOUT, crate::http::get(url, &headers, true, MAX_BYTES))
        .await
        .map_err(|_| "timeout".to_string())??;
    if code != 200 {
        return Err(format!("HTTP {code}"));
    }
    parse(&body, crate::now_ms())
}

fn parse(body: &[u8], now: u64) -> Result<Wall, String> {
    let r: ApiResponse = serde_json::from_slice(body).map_err(|e| format!("unexpected answer: {e}"))?;
    if !r.success {
        return Err("the shout-outs API reported an error".into());
    }
    let shoutouts: Vec<Shoutout> = r.shoutouts.into_iter().filter(|s| !s.name.trim().is_empty()).collect();
    Ok(Wall { total: r.total.unwrap_or(shoutouts.len() as u32), shoutouts, fetched_at: now })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The example from askit.fun's README_SHOUTOUTS.md.
    const SAMPLE: &str = r#"{
      "success": true, "total": 124, "count": 2, "page": 1, "limit": 50,
      "shoutouts": [
        { "id": 42, "name": "CinemaLover", "message": "Loving it!", "frequency": "recurring",
          "frequency_label": "Monthly Backer", "currency": "EUR", "amount": 25.0,
          "date": "2026-09-08", "created_at": "2026-09-08T12:30:00+02:00" },
        { "id": 41, "name": "HomeTheaterFan", "message": "", "frequency": "single",
          "frequency_label": "Supporter", "currency": "USD", "amount": 50.0,
          "date": "2026-09-07", "created_at": "2026-09-07T19:40:00+02:00" }
      ]
    }"#;

    #[test]
    fn reads_the_shoutouts_api() {
        let w = parse(SAMPLE.as_bytes(), 7).unwrap();
        assert_eq!((w.total, w.fetched_at, w.shoutouts.len()), (124, 7, 2));
        assert_eq!(w.shoutouts[0].frequency_label, "Monthly Backer");
        assert_eq!(w.shoutouts[1].amount, Some(50.0));
        // The cache is written in Kennel's own format and must read back the same.
        let again: Wall = serde_json::from_str(&serde_json::to_string(&w).unwrap()).unwrap();
        assert_eq!(again, w);

        assert!(parse(br#"{"success": false, "error": "Unauthorized"}"#, 0).is_err());
        assert!(parse(b"<html>404</html>", 0).is_err());
    }

    #[test]
    fn welcome_card_is_shown_until_dismissed_once() {
        let home = std::env::temp_dir().join(format!("kennel-support-test-{}", std::process::id()));
        std::fs::create_dir_all(home.join("config")).unwrap();
        let s = Support::new(&home);
        assert!(s.info().show_prompt);
        assert!(s.info().wall.is_none(), "no cache yet, and no network needed to say so");
        s.dismiss_prompt().unwrap();
        assert!(!s.info().show_prompt);
        assert!(!Support::new(&home).info().show_prompt, "remembered across launches");
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Needs internet. Kennel's own API only answers once askit.fun is deployed, so this reads
    /// AskIT Speed's, which has the same format. Run with: cargo test --release -- --ignored
    #[test]
    #[ignore]
    fn reads_a_live_shoutouts_api() {
        let w = tauri::async_runtime::block_on(fetch("https://askit.fun/api/askitspeed-shoutouts.php")).unwrap();
        assert!(w.total as usize >= w.shoutouts.len(), "{w:?}");
    }
}
