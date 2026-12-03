//! How Kennel looks, kept in `config\ui.json`: the theme (follow Windows, or always light or dark).
//! The app owns it so the window's own title bar can match before the page has loaded; the page
//! keeps a copy in localStorage only to paint the first frame in the right colours.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::supervisor::lock;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

impl Theme {
    /// For the window's title bar; `None` follows Windows.
    pub fn native(self) -> Option<tauri::Theme> {
        match self {
            Theme::System => None,
            Theme::Light => Some(tauri::Theme::Light),
            Theme::Dark => Some(tauri::Theme::Dark),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct File {
    theme: Theme,
}

pub struct UiPrefs {
    path: PathBuf,
    file: Mutex<File>,
}

impl UiPrefs {
    pub fn new(home: &Path) -> Self {
        let path = home.join("config").join("ui.json");
        let file = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        UiPrefs { path, file: Mutex::new(file) }
    }

    pub fn theme(&self) -> Theme {
        lock(&self.file).theme
    }

    pub fn set_theme(&self, theme: Theme) -> Result<Theme, String> {
        let mut file = lock(&self.file);
        if file.theme != theme {
            file.theme = theme;
            crate::config::save(&self.path, &*file)?;
        }
        Ok(file.theme)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_is_remembered() {
        let home = std::env::temp_dir().join(format!("kennel-ui-prefs-test-{}", std::process::id()));
        std::fs::create_dir_all(home.join("config")).unwrap();
        let prefs = UiPrefs::new(&home);
        assert_eq!(prefs.theme(), Theme::System, "follows Windows until chosen");
        prefs.set_theme(Theme::Light).unwrap();
        assert_eq!(UiPrefs::new(&home).theme(), Theme::Light);
        assert_eq!(serde_json::to_string(&Theme::Dark).unwrap(), "\"dark\"");
        assert_eq!(Theme::System.native(), None);
        let _ = std::fs::remove_dir_all(&home);
    }
}
