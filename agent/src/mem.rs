#[derive(Default)]
pub struct Memory {
    pub rss: u64,
    pub peak: u64,
}

#[cfg(target_os = "linux")]
pub fn sample() -> Memory {
    let mut m = Memory::default();
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            let mut fields = line.split_whitespace();
            let field = match fields.next() {
                Some("VmRSS:") => &mut m.rss,
                Some("VmHWM:") => &mut m.peak,
                _ => continue,
            };
            *field = fields
                .next()
                .and_then(|n| n.parse().ok())
                .unwrap_or_default();
        }
    }
    m
}

#[cfg(target_os = "macos")]
#[allow(deprecated)] // Use the Mach entry point already provided by libc.
pub fn sample() -> Memory {
    let mut m = Memory::default();
    // SAFETY: both kernel APIs receive aligned, initialized output structs of
    // the requested type and size. Only read results after successful calls.
    unsafe {
        let mut info: libc::mach_task_basic_info = std::mem::zeroed();
        let mut count = libc::MACH_TASK_BASIC_INFO_COUNT;
        if libc::task_info(
            libc::mach_task_self(),
            libc::MACH_TASK_BASIC_INFO,
            std::ptr::addr_of_mut!(info).cast(),
            &mut count,
        ) == 0
        {
            m.rss = info.resident_size / 1024;
            m.peak = info.resident_size_max / 1024;
        }
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            m.peak = m.peak.max(usage.ru_maxrss as u64 / 1024);
        }
    }
    m
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn sample() -> Memory {
    Memory::default()
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn process_memory() {
    let m = sample();
    assert!(m.rss > 0 && m.peak > 0);
}
