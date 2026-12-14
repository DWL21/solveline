use super::Output;
use crate::Options;
use std::{
    ffi::CString,
    fmt::Write as _,
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::MetadataExt,
    },
    path::{Component, Path},
    time::Instant,
};

// Resolve one component at a time relative to an open directory. Never follow
// symlinks, including the leaf, and never truncate until the inode is checked.
fn open(opt: &Options, path: &str, flags: i32) -> io::Result<File> {
    let writing = flags != libc::O_RDONLY;
    if writing && !opt.writable {
        return Err(io::Error::other("read-only workspace"));
    }
    let mut dir = File::open(&opt.root)?;
    let mut parts = Path::new(path)
        .components()
        .filter(|p| *p != Component::CurDir)
        .peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(io::Error::other("expected a path inside the workspace"));
        };
        let name = CString::new(name.as_encoded_bytes())?;
        let last = parts.peek().is_none();
        let mode = if last {
            flags
        } else {
            libc::O_DIRECTORY | libc::O_RDONLY
        };
        // SAFETY: dir and the NUL-terminated component remain live through openat.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                name.as_ptr(),
                mode | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
                0o644 as libc::c_int,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor owned by this File.
        dir = unsafe { File::from_raw_fd(fd) };
        if last {
            let meta = dir.metadata()?;
            if !meta.is_file() || (writing && meta.nlink() != 1) {
                return Err(io::Error::other(
                    "requires a regular file without hard links for writing",
                ));
            }
            return Ok(dir);
        }
    }
    Err(io::Error::other("missing file name"))
}

pub fn instructions(opt: &Options) -> io::Result<String> {
    let f = match open(opt, "AGENTS.md", libc::O_RDONLY) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
        other => other?,
    };
    let mut b = Vec::new();
    f.take(32768).read_to_end(&mut b)?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

pub fn read(
    opt: &Options,
    path: &str,
    offset: usize,
    limit: usize,
    deadline: Instant,
) -> io::Result<Output> {
    if offset == 0 || limit == 0 {
        return Err(io::Error::other("offset and limit start at 1"));
    }
    let mut r = BufReader::new(open(opt, path, libc::O_RDONLY)?);
    let mut line = 1;
    while line < offset {
        if Instant::now() >= deadline {
            return Err(io::Error::other("timeout"));
        }
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            return Ok(Output::ok(String::new()));
        }
        let n = if let Some(i) = buf.iter().position(|&b| b == b'\n') {
            line += 1;
            i + 1
        } else {
            buf.len()
        };
        r.consume(n);
    }
    let mut bytes = Vec::new();
    let mut text = String::new();
    let mut left = opt.read_bytes;
    for _ in 0..limit {
        bytes.clear();
        if left == 0 {
            break;
        }
        let n = r.by_ref().take(left as u64).read_until(b'\n', &mut bytes)?;
        if n == 0 {
            break;
        }
        left -= n;
        let _ = writeln!(
            text,
            "{line}: {}",
            String::from_utf8_lossy(bytes.strip_suffix(b"\n").unwrap_or(&bytes))
        );
        line += 1;
    }
    if !r.fill_buf()?.is_empty() {
        text.push_str("[truncated]\n")
    }
    Ok(Output::ok(text))
}

pub fn write(opt: &Options, path: &str, content: &str) -> io::Result<Output> {
    let mut file = open(opt, path, libc::O_WRONLY | libc::O_CREAT)?;
    file.set_len(0)?;
    file.write_all(content.as_bytes())?;
    Ok(Output::ok(format!("wrote {} bytes", content.len())))
}

pub fn edit(opt: &Options, path: &str, old: &str, new: &str) -> io::Result<Output> {
    if old.is_empty() {
        return Err(io::Error::other("empty old_text"));
    }
    let mut file = open(opt, path, libc::O_RDWR)?;
    let mut content = String::new();
    Read::by_ref(&mut file)
        .take(opt.read_bytes as u64 + 1)
        .read_to_string(&mut content)?;
    if content.len() > opt.read_bytes {
        return Err(io::Error::other("file exceeds edit byte limit"));
    }
    let pos = content
        .find(old)
        .ok_or_else(|| io::Error::other("old_text not found"))?;
    let next = pos + old.chars().next().unwrap().len_utf8();
    if content[next..].contains(old) {
        return Err(io::Error::other("old_text occurs multiple times"));
    }
    file.rewind()?;
    file.write_all(&content.as_bytes()[..pos])?;
    file.write_all(new.as_bytes())?;
    file.write_all(&content.as_bytes()[pos + old.len()..])?;
    let len = file.stream_position()?;
    file.set_len(len)?;
    Ok(Output::ok("edited".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink, time::Duration};

    #[test]
    fn guarded_files() {
        let mut o = crate::parse(lexopt::Parser::from_args(["exec", "x"]))
            .unwrap()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("solveline-files-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        o.root = dir.join("root");
        fs::create_dir(&o.root).unwrap();
        assert!(write(&o, "f", "abc").is_err());
        o.writable = true;
        let outside = dir.join("outside");
        fs::write(&outside, "unchanged").unwrap();
        symlink(&outside, o.root.join("link")).unwrap();
        symlink(&dir, o.root.join("up")).unwrap();
        fs::hard_link(&outside, o.root.join("hard")).unwrap();
        for p in [
            "../outside",
            "link",
            "up/outside",
            "hard",
            outside.to_str().unwrap(),
        ] {
            assert!(write(&o, p, "x").is_err());
            assert!(edit(&o, p, "unchanged", "x").is_err());
        }
        assert_eq!(fs::read_to_string(outside).unwrap(), "unchanged");
        write(&o, "f", "한글\naaa\nabc").unwrap();
        for old in ["none", "a", "aa", ""] {
            assert!(edit(&o, "f", old, "x").is_err())
        }
        edit(&o, "f", "aaa", "X").unwrap();
        assert_eq!(
            fs::read_to_string(o.root.join("f")).unwrap(),
            "한글\nX\nabc"
        );
        let end = Instant::now() + Duration::from_secs(2);
        assert_eq!(
            read(&o, "f", 2, 1, end).unwrap().text,
            "2: X\n[truncated]\n"
        );
        o.read_bytes = 2;
        assert_eq!(
            read(&o, "f", 3, 10, end).unwrap().text,
            "3: ab\n[truncated]\n"
        );
        o.writable = false;
        assert!(edit(&o, "f", "X", "Y").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
