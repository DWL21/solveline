#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;

use crate::Options;
use std::{io, process::Command};

pub fn shell(opt: &Options) -> io::Result<Command> {
    #[cfg(target_os = "macos")]
    return macos::shell(opt);

    #[cfg(target_os = "linux")]
    return linux::shell(opt);

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = opt;
        Err(io::Error::other("sandbox unavailable on this OS"))
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use crate::tools::bash;
    use std::{
        fs,
        time::{Duration, Instant},
    };

    #[test]
    fn shell_respects_write_policy_or_refuses_to_start() {
        let mut opt = crate::parse(lexopt::Parser::from_args(["exec", "x"]))
            .unwrap()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("solveline-policy-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        opt.root = dir.canonicalize().unwrap();
        #[cfg(target_os = "linux")]
        if !super::linux::tests::landlock_or_skip(&opt) {
            return fs::remove_dir_all(dir).unwrap();
        }
        let end = Instant::now() + Duration::from_secs(10);
        let marker = dir.join("probe");
        let result = bash::run(&opt, "printf started; printf nope > probe", 5, end);
        assert!(!marker.exists());
        match result {
            Ok(out) if out.text.contains("started") => {
                assert_ne!(out.exit, 0);
                opt.writable = true;
                let out = bash::run(&opt, "printf ok > probe", 5, end).unwrap();
                assert_eq!(out.exit, 0, "{}", out.text);
                assert_eq!(fs::read_to_string(marker).unwrap(), "ok");
            }
            #[cfg(target_os = "macos")]
            Ok(out) => {
                assert_ne!(out.exit, 0);
                assert!(
                    out.text.contains("sandbox_apply: Operation not permitted"),
                    "{}",
                    out.text
                );
            }
            other => panic!("sandbox unavailable: {:?}", other.err()),
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
