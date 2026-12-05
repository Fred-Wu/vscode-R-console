//! The OS owns lock lifetime, including abrupt extension-host/helper exit.
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;

fn acquire(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() { return Err(io::Error::other("registry lock is not a regular file")); }
    file.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => io::Error::from(io::ErrorKind::WouldBlock),
        std::fs::TryLockError::Error(error) => error,
    })?;
    Ok(file)
}

pub(crate) fn hold(path: &Path) -> io::Result<()> {
    let _lock = acquire(path)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(b"locked\n")?;
    stdout.flush()?;
    let mut command = Vec::new();
    io::stdin().take(65537).read_to_end(&mut command)?;
    if command.is_empty() { return Ok(()); }
    // The process owning the lock also owns the final filesystem operation.
    // Killing it cannot leave a parent-side rename/delete queued without a lock.
    match commit(&path.with_extension(""), &command) {
        Ok(()) => stdout.write_all(b"committed\n")?,
        Err(error) => {
            let code = match error.kind() {
                io::ErrorKind::NotFound => "ENOENT",
                io::ErrorKind::PermissionDenied => "EACCES",
                io::ErrorKind::StorageFull => "ENOSPC",
                io::ErrorKind::ReadOnlyFilesystem => "EROFS",
                io::ErrorKind::WouldBlock | io::ErrorKind::ResourceBusy => "EBUSY",
                io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => "EINVAL",
                _ => "EIO",
            };
            writeln!(stdout, "error:{code}")?;
            return Err(error);
        }
    }
    Ok(())
}

fn commit(registry: &Path, command: &[u8]) -> io::Result<()> {
    if command == b"D" {
        return match std::fs::remove_file(registry) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        };
    }
    if command.first() != Some(&b'R') || command.len() > 65536 {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let temporary = std::str::from_utf8(&command[1..])
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    std::fs::rename(temporary, registry)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusive_lock_is_released_with_its_handle() {
        let name: String = crate::protocol::secure_server_nonce().unwrap()[..16]
            .iter().map(|byte| format!("{byte:02x}")).collect();
        let path = std::env::temp_dir().join(format!("r-console-registry-{name}.lock"));
        let first = acquire(&path).unwrap();
        assert_eq!(acquire(&path).unwrap_err().kind(), io::ErrorKind::WouldBlock);
        drop(first);
        drop(acquire(&path).unwrap());
        std::fs::remove_file(path).unwrap();
    }
}
