use crate::Options;
use std::{ffi::OsString, io, process::Command};

pub fn shell(opt: &Options) -> io::Result<Command> {
    if opt.external {
        return Err(io::Error::other("--external-sandbox is Linux-only"));
    }
    let mut profile = String::from(
        "(version 1)(allow default)(deny file-write*)(allow file-write* (literal \"/dev/null\"))",
    );
    if opt.writable {
        profile.push_str("(allow file-write* (subpath (param \"ROOT\")))");
    }
    if !opt.network {
        profile.push_str("(deny network*)")
    }
    let mut root = OsString::from("ROOT=");
    root.push(&opt.root);
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    cmd.arg("-D")
        .arg(root)
        .arg("-p")
        .arg(profile)
        .arg("/bin/sh");
    Ok(cmd)
}
