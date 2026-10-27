# Kennel (working name)

A native Windows app that runs and watches the local dev + hosting stack. It replaces `_dodev.bat`,
the `start_tunnel.bat` `goto loop` scripts and the `for /l` worker loops. It still runs the same
commands and `.bat` files, but with no console windows. Output, health and restarts are all in one
place.

Built in Rust (Tauri 2 + tokio). One `Kennel.exe` (~12 MB). Idles at ~30 MB RAM.

## Run

`dist\Kennel.exe`. On first launch it creates `%APPDATA%\Kennel\config\services.json` from the
bundled default and writes logs next to it in `logs\`.

- **Closing the window keeps Kennel in the tray**, and your services keep running.
  Left-click the tray icon to reopen. Right-click it to start a stack, stop everything or quit.
- Launching it again just focuses the existing window.
- **Portable mode:** put a `config\services.json` next to the exe, and Kennel uses that folder instead.
  `KENNEL_HOME` overrides both.

## Build

```
cargo build --release
```

Output: `target\release\kennel.exe`. Needs Rust (MSVC toolchain) and WebView2, which ships with Windows 11.
The UI in `ui\` is embedded at compile time.

## How it replaces the batch files

| Before | Kennel |
| --- | --- |
| `wt new-tab` per service | Hidden processes; output per service or combined, also in `logs\<id>.log` |
| `for /l … timeout 2` worker loops | Watchdog mode **Loop**: re-runs after each exit, counts failed runs |
| `:loop / goto loop` tunnels | **Always restart** with growing waits (5s → 7.5s → … 60s); never gives up |
| Nothing notices a hung ComfyUI/llama | HTTP/TCP **health checks**, with startup grace and restart after N failures |
| Starting something twice by mistake | Port check before start. A taken port shows as *running outside Kennel* |
| Remembering start order | **Depends on**: tunnels wait for ComfyUI/llama, workers for their backend |
| `_dodev.bat` | **Stacks**: Local dev, Host Date2Night, Host objify |
| Orphaned python/php after a crash | Every service runs in a **Windows Job Object**. If Kennel dies, even when killed from Task Manager, its whole process tree goes with it |

Crash-loop guard: more than *N* crashes within the window, and the watchdog stops, marks the service
**failed**, and shows a Windows notification. Fix the cause, then press **Reset**.

## Code map

- `src/supervisor.rs`: one tokio actor per service (spawn, watchdog, backoff, health, logs)
- `src/job.rs`: Job Object wrapper (the only `unsafe` besides the system-stats FFI)
- `src/health.rs`: TCP / HTTP probes
- `src/main.rs`: window, tray, IPC commands
- `src/demo.rs`: `Kennel.exe --demo flaky|worker|hang`, fake services for the Demo stack
- `ui/`: the interface (plain HTML/CSS/JS)
- `legacy-node/`: the first Node prototype, kept for reference. Safe to delete.

## Not yet

- Start with Windows (could use `tauri-plugin-autostart`)
- Editing stacks in the UI (JSON only for now)
- HTTPS health checks (local `http://` only)
