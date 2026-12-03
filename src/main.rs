#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod build_info;
mod config;
mod demo;
mod health;
mod http;
#[cfg_attr(not(test), allow(dead_code))]
mod host;
mod job;
mod runner;
mod supervisor;
mod support;
mod system;
mod ui_prefs;
mod unzip;
mod update;

use config::{Paths, ServiceCfg};
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use supervisor::{lock, LogLine, Msg, Overview, Supervisor, UiEvent, CREATE_NO_WINDOW};
use support::{Support, Wall};
use system::{Sampler, SystemStats};
use ui_prefs::{Theme, UiPrefs};
use update::{Release, Updater};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartExt};
use tauri_plugin_notification::NotificationExt;

/// Passed by the Windows startup entry: boot straight into the tray.
const HIDDEN_ARG: &str = "--hidden";
use tokio::sync::mpsc;

pub use host::runner_file as host_file;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn spawn<F>(f: F) -> tauri::async_runtime::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    tauri::async_runtime::spawn(f)
}

type Sup<'a> = State<'a, Arc<Supervisor>>;
struct Stats(Mutex<SystemStats>);
struct Home(std::path::PathBuf);
struct AutostartItem(CheckMenuItem<Wry>);
struct StacksMenu(Submenu<Wry>);

/// Rebuilds the tray's "Start stack" submenu after stacks are added, renamed or removed.
fn refresh_stacks_menu(app: &AppHandle) {
    let Some(menu) = app.try_state::<StacksMenu>() else { return };
    if let Ok(items) = menu.0.items() {
        for item in items {
            let _ = menu.0.remove(&item);
        }
    }
    for p in app.state::<Arc<Supervisor>>().profiles() {
        if let Ok(item) = MenuItem::with_id(app, format!("profile:{}", p.id), &p.name, true, None::<&str>) {
            let _ = menu.0.append(&item);
        }
    }
}

/// Adds or removes Kennel's entry under HKCU\...\Run and keeps the tray and UI in sync.
fn apply_autostart(app: &AppHandle, on: bool) -> Result<bool, String> {
    let al = app.autolaunch();
    if al.is_enabled().map_err(|e| e.to_string())? != on {
        if on { al.enable() } else { al.disable() }.map_err(|e| e.to_string())?;
    }
    let now = al.is_enabled().map_err(|e| e.to_string())?;
    if let Some(item) = app.try_state::<AutostartItem>() {
        let _ = item.0.set_checked(now);
    }
    let _ = app.emit("autostart", now);
    Ok(now)
}

// ---- commands -----------------------------------------------------------

#[tauri::command]
fn overview(sup: Sup) -> Overview {
    sup.overview()
}

#[tauri::command]
fn system_stats(stats: State<Stats>) -> SystemStats {
    lock(&stats.0).clone()
}

#[tauri::command]
fn logs(sup: Sup, id: Option<String>, n: Option<usize>) -> Vec<LogLine> {
    match id {
        Some(id) => sup.get(&id).map(|h| lock(&h.shared).logs.iter().cloned().collect()).unwrap_or_default(),
        None => sup.merged_logs(n.unwrap_or(2000).min(6000)),
    }
}

#[tauri::command]
fn clear_logs(sup: Sup, id: String) {
    if let Some(h) = sup.get(&id) {
        lock(&h.shared).logs.clear();
    }
}

#[tauri::command]
fn service_action(sup: Sup, id: String, action: String) -> Result<(), String> {
    let h = sup.get(&id).ok_or("No such service")?;
    match action.as_str() {
        "start" => sup.start(id),
        "stop" => h.send(Msg::Stop(None)),
        "restart" => h.send(Msg::Restart("manual restart".into())),
        "reset" => h.send(Msg::Reset),
        _ => return Err(format!("Unknown action {action}")),
    }
    Ok(())
}

#[tauri::command]
async fn profile_action(sup: Sup<'_>, id: String, action: String) -> Result<(), String> {
    match action.as_str() {
        "start" => sup.start_profile(&id),
        "stop" => sup.stop_profile(&id).await,
        _ => return Err(format!("Unknown action {action}")),
    }
    Ok(())
}

#[tauri::command]
async fn stop_all(sup: Sup<'_>) -> Result<(), String> {
    sup.stop_all().await;
    Ok(())
}

#[tauri::command]
fn save_service(sup: Sup, cfg: ServiceCfg, create: bool) -> Result<(), String> {
    sup.upsert(cfg, create)
}

#[tauri::command]
async fn delete_service(app: AppHandle, sup: Sup<'_>, id: String) -> Result<(), String> {
    sup.remove(&id).await?;
    let _ = app.emit("reload", ());
    Ok(())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only http(s) links can be opened".into());
    }
    std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn reveal(home: State<Home>, what: String) -> Result<(), String> {
    let path = match what.as_str() {
        "config" => home.0.join("config"),
        "logs" => home.0.join("logs"),
        _ => return Err("Unknown location".into()),
    };
    std::process::Command::new("explorer").arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_group(app: AppHandle, sup: Sup, id: String, name: String) -> Result<(), String> {
    sup.rename_group(&id, &name)?;
    let _ = app.emit("groups", sup.groups());
    Ok(())
}

#[tauri::command]
fn create_group(app: AppHandle, sup: Sup, name: String) -> Result<config::Group, String> {
    let group = sup.create_group(&name)?;
    let _ = app.emit("groups", sup.groups());
    Ok(group)
}

#[tauri::command]
fn delete_group(app: AppHandle, sup: Sup, id: String) -> Result<(), String> {
    sup.delete_group(&id)?;
    let _ = app.emit("groups", sup.groups());
    Ok(())
}

#[tauri::command]
fn save_profile(app: AppHandle, sup: Sup, profile: config::Profile) -> Result<(), String> {
    sup.save_profile(profile)?;
    let _ = app.emit("profiles", sup.profiles());
    refresh_stacks_menu(&app);
    Ok(())
}

#[tauri::command]
fn delete_profile(app: AppHandle, sup: Sup, id: String) -> Result<(), String> {
    sup.delete_profile(&id)?;
    let _ = app.emit("profiles", sup.profiles());
    refresh_stacks_menu(&app);
    Ok(())
}

#[tauri::command]
fn move_service(sup: Sup, id: String, group: String) -> Result<(), String> {
    sup.move_service(&id, &group)
}

#[tauri::command]
fn get_notify(sup: Sup) -> bool {
    sup.notify_crashes()
}

#[tauri::command]
fn set_notify(sup: Sup, on: bool) -> Result<bool, String> {
    sup.set_notify_crashes(on)?;
    Ok(sup.notify_crashes())
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> Result<bool, String> {
    apply_autostart(&app, on)
}

/// The version (set only in Cargo.toml; tauri.conf.json falls back to it), build number and commit.
#[tauri::command]
fn build_info() -> build_info::BuildInfo {
    build_info::info()
}

#[tauri::command]
fn support_info(support: State<Support>) -> support::Info {
    support.info()
}

#[tauri::command]
fn dismiss_support_prompt(support: State<Support>) -> Result<(), String> {
    support.dismiss_prompt()
}

#[tauri::command]
async fn refresh_supporters(support: State<'_, Support>) -> Result<Wall, String> {
    support.refresh().await
}

#[tauri::command]
fn update_status(updater: State<Arc<Updater>>) -> update::Status {
    updater.status()
}

#[tauri::command]
async fn check_update(updater: State<'_, Arc<Updater>>) -> Result<Option<Release>, String> {
    updater.check().await
}

#[tauri::command]
fn set_update_auto_check(updater: State<Arc<Updater>>, on: bool) -> Result<bool, String> {
    updater.set_auto_check(on)
}

/// Only ever called from the update window, after you chose to update. Reports progress as
/// `update-progress` events, then restarts into the new Kennel; services keep running.
#[tauri::command]
async fn install_update(app: AppHandle, updater: State<'_, Arc<Updater>>) -> Result<(), String> {
    let events = app.clone();
    let exe = updater.install(move |p| { let _ = events.emit("update-progress", p); }).await?;
    update::start_new(&exe)?;
    app.exit(0);
    Ok(())
}

/// The automatic update check (see update.rs for when it's due). Tells the UI, which asks.
/// Debug builds don't look by themselves, so a dev build never offers to replace itself.
async fn check_for_update(app: AppHandle, max_age: Duration) {
    if cfg!(debug_assertions) {
        return;
    }
    let updater = app.state::<Arc<Updater>>().inner().clone();
    if let Some(release) = updater.check_if_due(max_age).await {
        let _ = app.emit("update-available", release);
    }
}

/// A little after start, then daily. Hourly ticks against the clock, so a PC that slept through
/// the day still checks soon after it wakes.
async fn update_checks(app: AppHandle) {
    tokio::time::sleep(update::STARTUP_GRACE).await;
    loop {
        check_for_update(app.clone(), update::RECHECK_DAILY).await;
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

#[tauri::command]
fn get_theme(prefs: State<UiPrefs>) -> Theme {
    prefs.theme()
}

/// Saves the theme and gives the window's title bar the same one.
#[tauri::command]
fn set_theme(app: AppHandle, prefs: State<UiPrefs>, theme: Theme) -> Result<Theme, String> {
    let theme = prefs.set_theme(theme)?;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_theme(theme.native());
    }
    Ok(theme)
}

#[tauri::command]
fn quit(app: AppHandle) -> Result<(), String> {
    // The runner keeps the services going; reopening Kennel picks them up again.
    app.exit(0);
    Ok(())
}

// ---- app ----------------------------------------------------------------

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Batches log lines (ComfyUI can print hundreds a second) and forwards everything to the UI.
async fn forward(app: AppHandle, sup: Arc<Supervisor>, mut rx: mpsc::UnboundedReceiver<UiEvent>) {
    let mut logs: Vec<LogLine> = Vec::new();
    let mut tick = tokio::time::interval(Duration::from_millis(120));
    let mut last_tip = String::new();
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                None => break,
                Some(UiEvent::Log(l)) => logs.push(l),
                Some(UiEvent::Service(s)) => {
                    let _ = app.emit("service", s);
                    let (up, total, attention) = sup.summary();
                    let tip = if attention > 0 {
                        format!("Kennel · {attention} need attention · {up}/{total} up")
                    } else {
                        format!("Kennel · {up}/{total} up")
                    };
                    if tip != last_tip {
                        if let Some(t) = app.tray_by_id("main") {
                            let _ = t.set_tooltip(Some(&tip));
                        }
                        last_tip = tip;
                    }
                }
                Some(UiEvent::Event(e)) => {
                    let _ = app.emit("event", e);
                }
                Some(UiEvent::Reloaded) => {
                    let _ = app.emit("config", ());
                    refresh_stacks_menu(&app);
                }
                Some(UiEvent::Alert(a)) => {
                    if sup.notify_crashes() {
                        let _ = app.notification().builder().title(&a.title).body(&a.body).show();
                    }
                }
            },
            _ = tick.tick() => {
                if !logs.is_empty() {
                    let _ = app.emit("logs", std::mem::take(&mut logs));
                }
            }
        }
    }
}

fn build_tray(app: &tauri::App, sup: &Arc<Supervisor>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Open Kennel", true, None::<&str>)?;
    let profiles = sup.profiles();
    let items: Vec<MenuItem<_>> = profiles
        .iter()
        .map(|p| MenuItem::with_id(app, format!("profile:{}", p.id), &p.name, true, None::<&str>))
        .collect::<Result<_, _>>()?;
    let refs: Vec<&dyn tauri::menu::IsMenuItem<_>> = items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<_>).collect();
    let stacks = Submenu::with_items(app, "Start stack", true, &refs)?;
    let stop = MenuItem::with_id(app, "stop-all", "Stop all services", true, None::<&str>)?;
    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows", true, enabled, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Kennel", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &sep, &stacks, &stop, &sep2, &autostart, &quit])?;
    app.manage(AutostartItem(autostart));
    app.manage(StacksMenu(stacks));

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("window icon"))
        .tooltip("Kennel")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            let sup = app.state::<Arc<Supervisor>>().inner().clone();
            let id = ev.id().as_ref().to_string();
            match id.as_str() {
                "show" => show_main(app),
                "stop-all" => {
                    spawn(async move { sup.stop_all().await });
                }
                "autostart" => {
                    // The menu flips its own checkmark on click; make the registry match it.
                    let want = app.state::<AutostartItem>().0.is_checked().unwrap_or(false);
                    if let Err(e) = apply_autostart(app, want) {
                        let _ = app.notification().builder().title("Start with Windows").body(&e).show();
                    }
                }
                "quit" => app.exit(0),
                other => {
                    if let Some(pid) = other.strip_prefix("profile:") {
                        sup.start_profile(pid);
                    }
                }
            }
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// Start-up failed, most often over a mistake in services.json. Kennel has no console window, so
/// without this it would simply not open: say why in a message box, then quit. The runner and the
/// services it runs are separate processes and keep going.
fn startup_failed(error: &str) -> ! {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let text = format!(
        "Kennel couldn't start.\n\n{error}\n\nIf this is about services.json, fix it in a text editor and open Kennel again. Services that are running keep running."
    );
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (text, title) = (wide(&text), wide("Kennel"));
    // SAFETY: both strings are NUL-terminated and outlive the call.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR) };
    std::process::exit(1);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--demo") {
        demo::run(args.get(i + 1).map(String::as_str).unwrap_or(""));
        return;
    }

    // After an update: wait for the previous Kennel to quit before single-instance looks for it.
    let updated = update::wait_for_previous(&args);
    static HID_ONCE: AtomicBool = AtomicBool::new(false);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .setup(move |app| {
            let paths = Paths::resolve().unwrap_or_else(|e| startup_failed(&format!("Kennel's folder: {e}")));
            let (tx, rx) = mpsc::unbounded_channel();
            let sup = Supervisor::new(&paths, tx).unwrap_or_else(|e| startup_failed(&e));
            app.manage(sup.clone());
            app.manage(Stats(Mutex::new(SystemStats::default())));
            app.manage(Home(paths.home.clone()));
            app.manage(Support::new(&paths.home));
            app.manage(Arc::new(Updater::new(&paths.home)));
            let ui = UiPrefs::new(&paths.home);
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_title(&build_info::window_title());
                // Before the window is first shown, so its title bar never flashes the other theme.
                let _ = w.set_theme(ui.theme().native());
            }
            app.manage(ui);

            spawn(forward(app.handle().clone(), sup.clone(), rx));

            let handle = app.handle().clone();
            spawn(async move {
                let mut sampler = Sampler::new();
                loop {
                    let s = sampler.sample().await;
                    *lock(&handle.state::<Stats>().0) = s.clone();
                    let _ = handle.emit("system", s);
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            });

            spawn(update_checks(app.handle().clone()));
            spawn(async {
                // The previous version may take a moment to let go of its file.
                tokio::time::sleep(Duration::from_secs(10)).await;
                let _ = tokio::task::spawn_blocking(update::clean_leftovers).await;
            });
            if updated {
                let body = format!("You're on Kennel {}. Your services kept running.", env!("CARGO_PKG_VERSION"));
                let _ = app.notification().builder().title("Kennel is up to date").body(&body).show();
            }

            build_tray(app, &sup)?;
            sup.autostart();
            // The window starts hidden (tauri.conf.json) so a login launch never flashes it.
            if !std::env::args().any(|a| a == HIDDEN_ARG) {
                show_main(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Brought up from the tray (or anywhere): look for an update if it's been a while.
            if let WindowEvent::Focused(true) = event {
                spawn(check_for_update(window.app_handle().clone(), update::RECHECK_ON_OPEN));
            }
            // Closing the window keeps the watchdog running in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                if !HID_ONCE.swap(true, Ordering::Relaxed) {
                    let _ = window
                        .app_handle()
                        .notification()
                        .builder()
                        .title("Kennel is still running")
                        .body("Your services keep running. Reopen or quit from the tray icon.")
                        .show();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            overview,
            system_stats,
            logs,
            clear_logs,
            service_action,
            profile_action,
            stop_all,
            save_service,
            delete_service,
            open_url,
            reveal,
            get_autostart,
            set_autostart,
            rename_group,
            create_group,
            delete_group,
            save_profile,
            delete_profile,
            move_service,
            get_notify,
            set_notify,
            build_info,
            support_info,
            dismiss_support_prompt,
            refresh_supporters,
            update_status,
            check_update,
            set_update_auto_check,
            install_update,
            get_theme,
            set_theme,
            quit
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kennel");
}
