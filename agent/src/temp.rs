use std::{
    fs::{File, OpenOptions, remove_file},
    io,
    os::unix::fs::OpenOptionsExt,
    sync::atomic::{AtomicU64, Ordering},
};

// Unlink immediately. Only the open descriptors keep the contents alive.
pub fn file() -> io::Result<File> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    for _ in 0..64 {
        let path = std::env::temp_dir().join(format!(
            "solveline-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(f) => {
                remove_file(path)?;
                return Ok(f);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::other("could not create private temporary file"))
}
