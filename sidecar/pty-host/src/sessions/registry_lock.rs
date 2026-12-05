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
            writeln!(stdout, "error:{}", error_code(&error))?;
            return Err(error);
        }
    }
    Ok(())
}

fn error_code(error: &io::Error) -> &'static str {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
        if matches!(error.raw_os_error().map(|code| code as u32),
            Some(ERROR_LOCK_VIOLATION | ERROR_SHARING_VIOLATION)) {
            return "EBUSY";
        }
    }
    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::StorageFull => "ENOSPC",
        io::ErrorKind::ReadOnlyFilesystem => "EROFS",
        io::ErrorKind::WouldBlock | io::ErrorKind::ResourceBusy => "EBUSY",
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => "EINVAL",
        _ => "EIO",
    }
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
        let error = acquire(&path).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
        assert_eq!(error_code(&error), "EBUSY");
        drop(first);
        drop(acquire(&path).unwrap());
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_contention_is_distinct_from_permanent_file_errors() {
        for (raw, expected) in [(32, "EBUSY"), (33, "EBUSY"), (5, "EACCES"),
            (39, "ENOSPC"), (112, "ENOSPC"), (31, "EIO")] {
            assert_eq!(error_code(&io::Error::from_raw_os_error(raw)), expected);
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_open_file_contention_recovers_when_the_handle_closes() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        let name: String = crate::protocol::secure_server_nonce().unwrap()[..16]
            .iter().map(|byte| format!("{byte:02x}")).collect();
        let path = std::env::temp_dir().join(format!("r-console-contention-{name}.json"));
        std::fs::write(&path, b"previous").unwrap();
        let holder = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&path).unwrap();
        let result = commit(&path, b"D");
        let previous = std::fs::read(&path).unwrap();
        drop(holder);
        commit(&path, b"D").unwrap();
        assert_eq!(previous, b"previous");
        assert_eq!(error_code(&result.unwrap_err()), "EBUSY");
    }

    #[cfg(unix)]
    #[test]
    fn unix_contention_is_distinct_from_permanent_file_errors() {
        for (raw, expected) in [(libc::EBUSY, "EBUSY"), (libc::EAGAIN, "EBUSY"),
            (libc::EWOULDBLOCK, "EBUSY"), (libc::EACCES, "EACCES"),
            (libc::EPERM, "EACCES"), (libc::ENOSPC, "ENOSPC"),
            (libc::EROFS, "EROFS"), (libc::EIO, "EIO")] {
            assert_eq!(error_code(&io::Error::from_raw_os_error(raw)), expected);
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_open_file_and_advisory_lock_allow_replacement_and_deletion() {
        let name: String = crate::protocol::secure_server_nonce().unwrap()[..16]
            .iter().map(|byte| format!("{byte:02x}")).collect();
        let path = std::env::temp_dir().join(format!("r-console-contention-{name}.json"));
        let temporary = path.with_extension("tmp");
        std::fs::write(&path, b"previous").unwrap();
        std::fs::write(&temporary, b"replacement").unwrap();
        let mut previous = File::open(&path).unwrap();
        previous.try_lock().unwrap();
        commit(&path, format!("R{}", temporary.to_str().unwrap()).as_bytes()).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"replacement");
        assert!(!temporary.exists());
        let mut replacement = File::open(&path).unwrap();
        replacement.try_lock().unwrap();
        commit(&path, b"D").unwrap();
        assert!(!path.exists());
        let mut contents = String::new();
        previous.read_to_string(&mut contents).unwrap();
        assert_eq!(contents, "previous");
        contents.clear();
        replacement.read_to_string(&mut contents).unwrap();
        assert_eq!(contents, "replacement");
    }
}
