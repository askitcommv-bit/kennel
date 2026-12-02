//! Which build this is, for the window title and About (see build.rs for where the values come from).

use serde::Serialize;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const BUILD: &str = env!("KENNEL_BUILD");
pub const COMMIT: &str = env!("KENNEL_COMMIT");

/// The window title every askit.fun desktop app uses.
pub fn window_title() -> String {
    format!("Kennel v{VERSION} — by askit.fun")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    pub version: &'static str,
    pub build: &'static str,
    pub commit: &'static str,
    pub title: String,
}

pub fn info() -> BuildInfo {
    BuildInfo { version: VERSION, build: BUILD, commit: COMMIT, title: window_title() }
}
