# Kennel (working name)

One window for the local dev + hosting stack. It replaces `_dodev.bat`, the
`start_tunnel.bat` `goto loop` scripts and the `for /l` worker loops. It still runs
the same commands and `.bat` files, but captures their output, monitors them, and restarts them
through a configurable watchdog.

Zero dependencies, Node ≥ 18.

## Run

- `Kennel.vbs`: no console window. Starts the supervisor and opens http://127.0.0.1:7777
- `start-console.bat`: same, with a console (handy while hacking on it)
- Running it again while it's already up just opens the dashboard.
- **Quit** in the dashboard stops all services and exits. Closing the browser tab does not.

## What it does

| Old way | Kennel |
| --- | --- |
| `wt new-tab` per service | Every process runs hidden; output goes to the dashboard (per-service or merged), plus `logs/<id>.log` |
| `for /l … timeout 2` worker loops | Watchdog mode **Loop**: re-run after each exit, with a configurable delay and a crash guard |
| `:loop / goto loop` tunnels | Mode **Always**: exponential backoff (5s → 7.5s → … max 60s), never gives up (`maxRestarts: 0`) |
| Nothing notices a hung ComfyUI/llama | HTTP/TCP **health checks** with startup grace, and an optional restart after N failures |
| Starting things twice by accident | Port check before start. If the port is taken, the service shows as *running outside* instead |
| Remember the start order | `dependsOn`: tunnels wait for ComfyUI/llama, workers wait for their backend |
| `_dodev.bat` | **Profiles**: Local dev, Host Date2Night, Host objify (one click each) |

Crash-loop guard: more than `maxRestarts` crashes within `windowSec`, and the watchdog
stops trying, marks the service **failed**, and shows a toast. Fix the cause, then press **Reset**.

## Config

Everything is in `config/services.json`, and the Settings tab writes to the same file.
The **Demo** profile runs three fake services (crashing, looping, hanging), so you can watch
the watchdog without touching the real stack.

## Prototype limits / next steps

- Kennel doesn't adopt processes started elsewhere. It only detects them by port.
- If Kennel is hard-killed (Task Manager), its children are orphaned. A Windows Job Object
  would fix this.
- Profiles are edited in the JSON only.
- Could become a tray app (Electron/Tauri) with "start with Windows" and native notifications.
