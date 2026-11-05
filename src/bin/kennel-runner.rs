//! Keeps Kennel's services running while the app itself is closed or being updated.
//! Started by the app as `kennel-runner.exe --home <Kennel folder>`; see host.rs.
#![windows_subsystem = "windows"]

#[path = "../host.rs"]
mod host;
#[path = "../job.rs"]
mod job;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let Some(home) = args.iter().position(|a| a == "--home").and_then(|i| args.get(i + 1)) else {
        std::process::exit(64);
    };
    if host::serve(std::path::Path::new(home), true).is_err() {
        std::process::exit(1);
    }
}
