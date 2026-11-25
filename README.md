# Kennel

[![Support Kennel](https://img.shields.io/badge/Support-Kennel-e3829c?logo=githubsponsors&logoColor=white)](https://askit.fun/kennel/support/)

All your local servers, tunnels and workers in one window, for Windows.

Local development tends to sprawl: a PHP dev server here, an SSH tunnel there, a queue worker, an AI
backend, each started by its own script in its own console window, and each one quietly dying when
you're not looking. Kennel puts them in one place:

- **No console clutter.** It runs the same commands and `.bat` files you already use, hidden, with
  each service's output kept in the app and in a log file.
- **Easy monitoring.** See what's up, what crashed and what's stuck at a glance. Health checks
  (port open or an HTTP request) catch a process that's running but no longer answering.
- **Automatic restarts.** Always, on failure, or in a loop for workers that do one job and exit, with
  growing waits and a crash-loop guard that notifies you instead of spinning forever.
- **Grouped the way you work.** Sort services into categories, and start whole stacks ("Local dev",
  "Hosting") in one click from the app or the tray.
- **Front end and back end apart.** Services run in a tiny background runner, so closing or updating
  the app window never interrupts them.

![Kennel overview](docs/overview.jpg)

Free, with no ads and no tracking. If it saves you time, you can
[support Kennel](https://askit.fun/kennel/support/). More at [askit.fun/kennel](https://askit.fun/kennel/).
Built in Rust (Tauri 2 + tokio). Two files, kept side by side: `Kennel.exe` (the app, ~13 MB) and `kennel-runner.exe` (~0.5 MB, holds the
running services). Idles at ~30 MB RAM.

## Run

`dist\Kennel.exe`. On first launch it creates `%APPDATA%\Kennel\config\services.json` from the
bundled default and writes logs next to it in `logs\`.

- **Closing the window keeps Kennel in the tray**, and your services keep running.
  Left-click the tray icon to reopen. Right-click it to start a stack, stop everything or quit.
- **Quitting or updating Kennel doesn't stop your services.** They run inside `kennel-runner.exe`,
  which Kennel starts on its own. Reopen Kennel and it picks them up again. While Kennel is closed,
  nothing restarts a service that crashes. To stop everything, use *Stop all services* before quitting.
  The runner exits by itself 30 s after nothing is running and Kennel is closed.
- Launching it again just focuses the existing window.
- **Portable mode:** put a `config\services.json` next to the exe, and Kennel uses that folder instead.
  `KENNEL_HOME` overrides both.

## Build

```
cargo build --release
```

Output: `target\release\kennel.exe` and `target\release\kennel-runner.exe`. Needs Rust (MSVC toolchain) and WebView2, which ships with Windows 11.
The UI in `ui\` is embedded at compile time.

If the askit.fun admin ever protects Kennel's shout-outs API with a key, set `KENNEL_SHOUTOUTS_API_KEY`
when building and Kennel sends it as `X-API-Key`. Without it the public API is used.

## Supporting Kennel

Kennel is free, with no ads and no tracking. On first launch a small card at the bottom of the sidebar
says so and links to [askit.fun/kennel/support](https://askit.fun/kennel/support/). It only asks once:
however the card is closed, `config\support.json` remembers it. The heart next to the app name opens
the support link and the supporters' shout-outs any time.

The shout-outs come from `https://askit.fun/api/kennel-shoutouts.php`, fetched only when that panel is
opened. That is the only request Kennel makes on its own (health checks go only where you point them). The last list is kept in
`cache\supporters.json`, so it still shows offline; if askit.fun can't be reached, nothing else changes.

## What it replaces

| Without Kennel | With Kennel |
| --- | --- |
| A console window (or terminal tab) per service | Hidden processes; output per service or combined, also in `logs\<id>.log` |
| `for /l … timeout 2` loops around a worker that does one job and exits | Watchdog mode **Loop**: re-runs after each exit, counts failed runs |
| `:loop / goto loop` scripts that restart a tunnel when it drops | **Always restart** with growing waits (5s → 7.5s → … 60s) |
| Nothing notices a server that hangs but stays alive | HTTP/TCP **health checks**, with startup grace and restart after N failures |
| Starting something twice by mistake | Port check before start. A taken port shows as *running outside Kennel* |
| Remembering what to start first | **Depends on**: a tunnel waits for the backend it exposes, a worker for its API |
| One startup script per setup | **Stacks**: start "Local dev" or "Hosting" in one click |
| Orphaned python/php processes after a crash | Every service runs in a **Windows Job Object** owned by the runner. Stopping a service takes its whole process tree down, and if the runner itself dies, even when killed from Task Manager, every service goes with it |

Crash-loop guard: after *N* crashes within the window, the watchdog stops, marks the service
**failed**, and shows a Windows notification. Fix the cause, then press **Reset**.

Ports are read from the command (`:8000`, `--port 4269`), so you normally set them nowhere else.
An HTTP health check can be just a path (`/system_stats`), which follows the service's port.

`services.json` can be edited by hand or by a script while Kennel runs. Within a second Kennel applies
the change as if it had been made in the app: new services appear (and start if set to auto-start),
removed ones stop, and edited running ones show *Restart to apply*. A file with a mistake in it is
ignored, and Activity says what's wrong.

## Tests

```
cargo test --release
node tests/port-detection.test.js
```

## Code map

- `src/supervisor.rs`: one tokio actor per service (spawn, watchdog, backoff, health, logs)
- `src/host.rs`: the runner (`kennel-runner.exe`, entry point in `src/bin/`). Deliberately small: start, pass output on, report exits, kill. Everything else lives in the app, so it rarely needs an update
- `src/runner.rs`: the app's connection to the runner (starts it when needed, reconnects)
- `src/job.rs`: Job Object wrapper (the only `unsafe` besides the system-stats FFI)
- `src/health.rs`: TCP / HTTP / HTTPS probes (HTTPS uses Windows' own TLS and accepts self-signed local certificates)
- `src/http.rs`: the small HTTP/1.0 client behind health checks and the supporters wall
- `src/support.rs`: the one-time support card's state and the supporters wall (fetch, cache)
- `src/main.rs`: window, tray, IPC commands
- `src/demo.rs`: `Kennel.exe --demo flaky|worker|hang`, fake services for the Demo stack
- `ui/`: the interface (plain HTML/CSS/JS; `support.js` is the support card and panel)
- `legacy-node/`: the first Node prototype, kept for reference. Safe to delete.

## Managing things in the app

- **Stacks:** the + next to *Stacks*, or right-click a stack to start, stop, edit or delete it. The tray's *Start stack* menu follows.
- **Groups:** right-click a group heading to rename it, add a new one, or delete an empty one. Drag services between groups.
- **Services:** right-click for start/stop/restart, duplicate or remove.
