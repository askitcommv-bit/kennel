use crate::supervisor::CREATE_NO_WINDOW;
use serde::Serialize;
use std::time::Duration;
use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::GetSystemTimes;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemStats {
    pub cpu: Option<u32>,
    pub mem_used: u64,
    pub mem_total: u64,
    pub gpus: Vec<Gpu>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    pub util: u32,
    pub mem_used: u64,
    pub mem_total: u64,
    pub temp: u32,
}

pub struct Sampler {
    last: Option<(u64, u64)>,
    nvidia: bool,
}

fn ft(f: &FILETIME) -> u64 {
    ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
}

impl Sampler {
    pub fn new() -> Self {
        Sampler { last: None, nvidia: true }
    }

    pub async fn sample(&mut self) -> SystemStats {
        let mut stats = SystemStats::default();
        unsafe {
            let (mut idle, mut kernel, mut user) = (std::mem::zeroed(), std::mem::zeroed(), std::mem::zeroed());
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 {
                // Kernel time includes idle time.
                let (idle, total) = (ft(&idle), ft(&kernel) + ft(&user));
                if let Some((li, lt)) = self.last {
                    let dt = total.saturating_sub(lt);
                    if dt > 0 {
                        stats.cpu = Some((100.0 * (1.0 - idle.saturating_sub(li) as f64 / dt as f64)).round().clamp(0.0, 100.0) as u32);
                    }
                }
                self.last = Some((idle, total));
            }
            let mut mem: MEMORYSTATUSEX = std::mem::zeroed();
            mem.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
            if GlobalMemoryStatusEx(&mut mem) != 0 {
                stats.mem_total = mem.ullTotalPhys;
                stats.mem_used = mem.ullTotalPhys - mem.ullAvailPhys;
            }
        }
        if self.nvidia {
            stats.gpus = self.gpus().await;
        }
        stats
    }

    async fn gpus(&mut self) -> Vec<Gpu> {
        let mut cmd = tokio::process::Command::new("nvidia-smi");
        cmd.args([
            "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
            "--format=csv,noheader,nounits",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true);
        let out = match tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
            Ok(Ok(o)) if o.status.success() => o,
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                self.nvidia = false;
                return vec![];
            }
            _ => return vec![],
        };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.split(',').map(str::trim).collect();
                Some(Gpu {
                    name: f.first()?.to_string(),
                    util: f.get(1)?.parse().ok()?,
                    mem_used: f.get(2)?.parse().ok()?,
                    mem_total: f.get(3)?.parse().ok()?,
                    temp: f.get(4)?.parse().ok()?,
                })
            })
            .collect()
    }
}
