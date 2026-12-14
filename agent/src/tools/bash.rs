use super::Output;
use crate::{Options, sandbox, temp};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    os::unix::process::CommandExt,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub fn run(opt: &Options, script: &str, seconds: u64, deadline: Instant) -> io::Result<Output> {
    let mut cmd = sandbox::shell(opt)?;
    cmd.current_dir(&opt.root)
        .arg("-c")
        .arg(script)
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_HOME");
    let end = deadline.min(Instant::now() + Duration::from_secs(seconds.clamp(1, 600)));
    capture(cmd, end, opt.output_bytes)
}

pub(crate) fn capture(mut cmd: Command, end: Instant, cap: usize) -> io::Result<Output> {
    let mut f = temp::file()?;
    let mut child = cmd
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(f.try_clone()?)
        .stderr(f.try_clone()?)
        .spawn()?;
    let status = loop {
        match child.try_wait() {
            Ok(None) if Instant::now() < end => thread::sleep(
                Duration::from_millis(10).min(end.saturating_duration_since(Instant::now())),
            ),
            result => break result,
        }
    };
    // SAFETY: process_group(0) made this child's positive PID its group ID.
    // Kill remaining group members even when the shell exited normally.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.wait();
    let status = status?;
    let exit = status.map_or(124, |s| s.code().unwrap_or(-1));
    let bytes = f.metadata()?.len();
    let excerpt = preview(&mut f, bytes, cap)?;
    let label = if status.is_none() { "timeout, " } else { "" };
    Ok(Output {
        text: format!("{label}exit={exit}, bytes={bytes}\n{excerpt}"),
        exit,
        bytes,
    })
}

fn preview(f: &mut File, bytes: u64, cap: usize) -> io::Result<String> {
    f.rewind()?;
    let mut buf = Vec::new();
    if bytes <= cap as u64 {
        f.take(bytes).read_to_end(&mut buf)?;
        return Ok(String::from_utf8_lossy(&buf).into_owned());
    }
    let tail = cap / 2;
    f.take((cap - tail) as u64).read_to_end(&mut buf)?;
    let mut out = String::from_utf8_lossy(&buf).into_owned();
    out.push_str("\n[truncated]\n");
    buf.clear();
    f.seek(SeekFrom::Start(bytes - tail as u64))?;
    f.take(tail as u64).read_to_end(&mut buf)?;
    out.push_str(&String::from_utf8_lossy(&buf));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn truncation_and_timeout() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "printf 0123456789; printf xy >&2; exit 7"]);
        let out = capture(cmd, Instant::now() + Duration::from_secs(3), 6).unwrap();
        assert_eq!((out.bytes, out.exit), (12, 7));
        assert!(out.text.ends_with("012\n[truncated]\n9xy"));
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 10 & wait"]);
        let start = Instant::now();
        let out = capture(cmd, start + Duration::from_millis(50), 16).unwrap();
        assert_eq!(out.exit, 124);
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
