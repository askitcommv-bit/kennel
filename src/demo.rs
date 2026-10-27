//! `Kennel.exe --demo <kind>`: tiny fake services for trying the watchdog
//! without touching the real stack.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn rand() -> f64 {
    let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().subsec_nanos() ^ std::process::id().wrapping_mul(2654435761);
    (n % 10_000) as f64 / 10_000.0
}

pub fn run(kind: &str) {
    match kind {
        "flaky" => flaky(),
        "worker" => worker(),
        "hang" => hang(),
        _ => {
            eprintln!("unknown demo '{kind}' (try flaky, worker, hang)");
            std::process::exit(64);
        }
    }
}

/// A server that crashes after 5–15 s.
fn flaky() {
    let life = Duration::from_secs_f64(5.0 + rand() * 10.0);
    println!("flaky server up, will crash in {:.1}s", life.as_secs_f64());
    let t0 = Instant::now();
    let mut i = 0;
    while t0.elapsed() < life {
        sleep(Duration::from_millis(1200));
        i += 1;
        println!("handled request #{i}");
    }
    eprintln!("FATAL: segmentation fault (simulated)");
    std::process::exit(1);
}

/// One job per run, like ai_worker.php. Fails 10% of the time.
fn worker() {
    let job = 1000 + (rand() * 9000.0) as u32;
    let ms = 800 + (rand() * 2000.0) as u64;
    println!("picked job #{job}");
    sleep(Duration::from_millis(ms));
    if rand() < 0.1 {
        eprintln!("job #{job} failed: upstream returned 502");
        std::process::exit(2);
    }
    println!("job #{job} done in {ms}ms");
}

/// An HTTP API on :7790 that stops answering after 25 s while staying alive.
fn hang() {
    let listener = TcpListener::bind("127.0.0.1:7790").unwrap_or_else(|e| {
        eprintln!("cannot bind :7790: {e}");
        std::process::exit(1);
    });
    println!("hanging API listening on :7790");
    let t0 = Instant::now();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for mut s in listener.incoming().flatten() {
            if t0.elapsed() > Duration::from_secs(25) {
                held.push(s); // accept, never answer
                continue;
            }
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }
    });
    sleep(Duration::from_secs(25));
    eprintln!("WARN: event loop wedged (simulated); requests will now hang");
    loop {
        sleep(Duration::from_secs(5));
        println!("still alive (pid {})", std::process::id());
    }
}
