use crate::Options;
use landlock::{
    ABI, AccessFs, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset, RulesetAttr,
    RulesetCreatedAttr,
};
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
    SeccompRule,
};
use std::{
    collections::BTreeMap,
    io,
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::process::CommandExt,
    },
    process::Command,
};

// Prepare everything that can allocate or lock in the parent. ABI v3 covers
// truncate as well as opening for write and cross-directory references.
fn filesystem(opt: &Options) -> io::Result<OwnedFd> {
    let writes = AccessFs::from_write(ABI::V3);
    let mut rules = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(writes)
        .map_err(io::Error::other)?
        .create()
        .map_err(io::Error::other)?;
    let mut allow = |path: &std::path::Path, rights| -> io::Result<()> {
        let fd = PathFd::new(path).map_err(io::Error::other)?;
        (&mut rules)
            .add_rule(PathBeneath::new(fd, rights))
            .map_err(io::Error::other)?;
        Ok(())
    };
    allow("/dev/null".as_ref(), writes & AccessFs::from_file(ABI::V3))?;
    if opt.writable {
        allow(&opt.root, writes)?;
        allow("/tmp".as_ref(), writes)?;
    }
    Option::<OwnedFd>::from(rules).ok_or_else(|| io::Error::other("Landlock unavailable"))
}

fn filter(network: bool) -> io::Result<BpfProgram> {
    use libc::*;
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = [
        SYS_ptrace,
        SYS_mount,
        SYS_umount2,
        SYS_pivot_root,
        SYS_move_mount,
        SYS_open_tree,
        SYS_fsopen,
        SYS_fsconfig,
        SYS_fsmount,
        SYS_fspick,
        SYS_mount_setattr,
        SYS_unshare,
        SYS_setns,
        SYS_bpf,
        SYS_kexec_load,
        SYS_kexec_file_load,
        SYS_init_module,
        SYS_finit_module,
        SYS_delete_module,
        SYS_io_uring_setup,
        SYS_io_uring_enter,
        SYS_io_uring_register,
    ]
    .into_iter()
    .map(|nr| (nr, Vec::new()))
    .collect();
    if !network {
        for family in [AF_INET, AF_INET6] {
            let cond =
                SeccompCondition::new(0, SeccompCmpArgLen::Dword, SeccompCmpOp::Eq, family as u64)
                    .map_err(io::Error::other)?;
            rules
                .entry(SYS_socket)
                .or_default()
                .push(SeccompRule::new(vec![cond]).map_err(io::Error::other)?);
        }
    }
    let arch = std::env::consts::ARCH
        .try_into()
        .map_err(io::Error::other)?;
    let program: BpfProgram = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(EPERM as u32),
        arch,
    )
    .map_err(io::Error::other)?
    .try_into()
    .map_err(io::Error::other)?;
    // seccompiler kills foreign audit architectures. x32 shares AUDIT_ARCH_X86_64
    // but sets __X32_SYSCALL_BIT in seccomp_data.nr.
    #[cfg(target_arch = "x86_64")]
    let program = {
        use seccompiler::sock_filter;
        let mut guard = vec![
            sock_filter {
                code: 0x20,
                jt: 0,
                jf: 0,
                k: 0,
            },
            sock_filter {
                code: 0x45,
                jt: 0,
                jf: 1,
                k: 0x4000_0000,
            },
            sock_filter {
                code: 0x06,
                jt: 0,
                jf: 0,
                k: SECCOMP_RET_KILL_PROCESS,
            },
        ];
        guard.extend(program);
        guard
    };
    Ok(program)
}

pub fn shell(opt: &Options) -> io::Result<Command> {
    let bpf = filter(opt.network)?;
    if opt.external {
        // 컨테이너가 쓰기를 막는 경우에만 Landlock을 생략한다. 루트가 쓰기 가능하면
        // 바깥 격리가 없다고 보고 거부한다(플래그만으로 격리를 끌 수 없게).
        if !root_read_only()? {
            return Err(io::Error::other(
                "--external-sandbox needs a read-only root filesystem",
            ));
        }
        return Ok(confine(None, bpf));
    }
    let rules = filesystem(opt)?;
    Ok(confine(Some(rules), bpf))
}

fn root_read_only() -> io::Result<bool> {
    // SAFETY: statvfs fills a zeroed struct for a static NUL-terminated path.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c"/".as_ptr(), &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(st.f_flag & libc::ST_RDONLY != 0)
}

/// rlimit·no_new_privs·(있으면) Landlock·seccomp를 순서대로 거는 셸 명령.
/// 운영 경로는 언제나 Landlock 규칙을 넘긴다(`shell`). `None`은 Landlock이 없는 커널에서
/// seccomp·rlimit만 따로 검사하는 테스트에서만 쓴다.
fn confine(rules: Option<OwnedFd>, bpf: BpfProgram) -> Command {
    let mut cmd = Command::new("/bin/sh");
    // SAFETY: captured FDs and BPF storage live until exec. The callback uses
    // syscall-only operations, with no heap allocation, locks or formatting.
    unsafe {
        cmd.pre_exec(move || {
            for (resource, max) in [
                (libc::RLIMIT_CORE, 0),
                (libc::RLIMIT_NPROC, 256),
                (libc::RLIMIT_FSIZE, 1 << 30),
            ] {
                let mut limit = libc::rlimit {
                    rlim_cur: 0,
                    rlim_max: 0,
                };
                if libc::getrlimit(resource, &mut limit) != 0 {
                    return Err(io::Error::last_os_error());
                }
                limit.rlim_cur = limit.rlim_cur.min(max);
                limit.rlim_max = limit.rlim_max.min(max);
                if libc::setrlimit(resource, &limit) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            if let Some(rules) = &rules
                && libc::syscall(libc::SYS_landlock_restrict_self, rules.as_raw_fd(), 0u32) != 0
            {
                return Err(io::Error::last_os_error());
            }
            seccompiler::apply_filter(&bpf).map_err(|_| io::Error::from_raw_os_error(libc::EPERM))
        });
    }
    cmd
}

// Linux 전용 격리 검사. python3로 시스템 호출을 직접 시도한다(Docker 테스트 이미지·pahidc에 있음).
#[cfg(test)]
pub(crate) mod tests {
    use crate::{Options, tools::bash};
    use std::{
        fs,
        path::PathBuf,
        time::{Duration, Instant},
    };

    fn setup(name: &str, writable: bool, network: bool) -> (Options, PathBuf) {
        let mut opt = crate::parse(lexopt::Parser::from_args(["exec", "x"]))
            .unwrap()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("sl-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir(&dir).unwrap();
        opt.root = dir.canonicalize().unwrap();
        opt.writable = writable;
        opt.network = network;
        (opt, dir)
    }

    fn sh(opt: &Options, script: &str) -> (i32, String) {
        let out = bash::run(opt, script, 20, Instant::now() + Duration::from_secs(30)).unwrap();
        (out.exit, out.text)
    }

    /// Landlock 없이 seccomp·rlimit만 건 셸(Landlock이 없는 커널에서도 돈다)
    fn sh_seccomp(opt: &Options, script: &str) -> (i32, String) {
        let mut cmd = super::confine(None, super::filter(opt.network).unwrap());
        cmd.current_dir(&opt.root).arg("-c").arg(script);
        let out = bash::capture(
            cmd,
            Instant::now() + Duration::from_secs(30),
            opt.output_bytes,
        )
        .unwrap();
        (out.exit, out.text)
    }

    /// 커널이 Landlock(ABI 3)을 지원하지 않으면 false. SOLVELINE_REQUIRE_LANDLOCK=1이면 실패시킨다.
    pub(crate) fn landlock_or_skip(opt: &Options) -> bool {
        match super::filesystem(opt) {
            Ok(_) => true,
            Err(e) if std::env::var_os("SOLVELINE_REQUIRE_LANDLOCK").is_none() => {
                eprintln!("SKIP Landlock unavailable: {e}");
                false
            }
            Err(e) => panic!("Landlock required: {e}"),
        }
    }

    #[test]
    fn external_sandbox_needs_read_only_root() {
        let (mut opt, dir) = setup("external", true, false);
        opt.external = true;
        match super::root_read_only().unwrap() {
            true => assert!(super::shell(&opt).is_ok()),
            false => assert!(super::shell(&opt).is_err()),
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn shell_refuses_without_landlock() {
        let (opt, dir) = setup("refuse", true, false);
        if super::filesystem(&opt).is_err() {
            assert!(super::shell(&opt).is_err());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    const PY_SOCKET: &str = r#"python3 -c '
import socket, sys
fam = getattr(socket, sys.argv[1])
try:
    socket.socket(fam, socket.SOCK_STREAM).close(); print("open")
except PermissionError: print("denied")
' "#;

    #[test]
    fn network_off_blocks_inet_but_keeps_unix() {
        let (opt, dir) = setup("net-off", true, false);
        for (fam, want) in [
            ("AF_INET", "denied"),
            ("AF_INET6", "denied"),
            ("AF_UNIX", "open"),
        ] {
            let (code, text) = sh_seccomp(&opt, &format!("{PY_SOCKET}{fam}"));
            assert_eq!(code, 0, "{text}");
            assert!(text.trim_end().ends_with(want), "{fam}: {text}");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn network_on_allows_inet() {
        let (opt, dir) = setup("net-on", true, true);
        let (_, text) = sh_seccomp(&opt, &format!("{PY_SOCKET}AF_INET"));
        assert!(text.trim_end().ends_with("open"), "{text}");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn workspace_write_is_confined() {
        let (opt, dir) = setup("confined", true, false);
        if !landlock_or_skip(&opt) {
            return fs::remove_dir_all(dir).unwrap();
        }
        let outside = PathBuf::from(format!("/var/tmp/sl-outside-{}", std::process::id()));
        let (code, text) = sh(
            &opt,
            "printf ok > inside && printf ok > /tmp/sl-tmp-probe && echo done",
        );
        assert_eq!(code, 0, "{text}");
        assert_eq!(fs::read_to_string(dir.join("inside")).unwrap(), "ok");
        let (code, _) = sh(&opt, &format!("printf no > {}", outside.display()));
        assert_ne!(code, 0);
        assert!(!outside.exists());
        let (code, _) = sh(&opt, "printf no >> /etc/hostname");
        assert_ne!(code, 0);
        let _ = fs::remove_file("/tmp/sl-tmp-probe");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn namespaces_ptrace_and_limits_are_blocked() {
        let (opt, dir) = setup("syscalls", true, false);
        let (code, text) = sh_seccomp(
            &opt,
            r#"python3 -c '
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
for name, rc in [("unshare", libc.unshare(0x10000000)), ("ptrace", libc.ptrace(0, 0, 0, 0)), ("mount", libc.mount(b"none", b"/mnt", b"tmpfs", 0, None))]:
    print(name, "denied" if rc == -1 and ctypes.get_errno() == 1 else "allowed:%d/%d" % (rc, ctypes.get_errno()))
'; echo core=$(awk '/^Max core/ {print $5}' /proc/self/limits) nproc=$(awk '/^Max processes/ {print $3}' /proc/self/limits)"#,
        );
        assert_eq!(code, 0, "{text}");
        for name in ["unshare", "ptrace", "mount"] {
            assert!(text.contains(&format!("{name} denied")), "{text}");
        }
        assert!(text.contains("core=0"), "{text}");
        let nproc: u64 = text.split("nproc=").nth(1).unwrap().trim().parse().unwrap();
        assert!(nproc <= 256, "{text}");
        fs::remove_dir_all(dir).unwrap();
    }
}
