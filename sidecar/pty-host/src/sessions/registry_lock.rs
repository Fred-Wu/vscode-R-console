//! The OS owns lock lifetime, including abrupt extension-host/helper exit.
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
#[cfg(any(windows, test))]
use std::{sync::{Arc, mpsc, atomic::{AtomicUsize, Ordering}}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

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
    hold_with_io(path, &mut io::stdin().lock(), &mut io::stdout().lock())
}

fn hold_with_io(path: &Path, input: &mut impl Read, stdout: &mut impl Write) -> io::Result<()> {
    let _lock = acquire(path)?;
    stdout.write_all(b"locked\n")?;
    stdout.flush()?;
    let mut command = Vec::new();
    input.take(65537).read_to_end(&mut command)?;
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

// Retrieve keys before taking the filesystem lock; use the existing verified
// Windows client and the same lock owner for the final replacement/deletion.
#[cfg(windows)]
pub(crate) fn save(path: &Path) -> io::Result<()> {
    save_with_io(path, &mut io::stdin().lock(), &mut io::stdout().lock(),
        crate::sessions::registry_key_client::read_until)
}

#[cfg(any(windows, test))]
const MAX_BATCH_KEYS: usize = 256;
#[cfg(any(windows, test))]
const KEY_WORKERS: usize = 4;
#[cfg(any(windows, test))]
type KeyResult = io::Result<crate::sessions::registry_key::Key>;

#[cfg(any(windows, test))]
fn key_timeout() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "session key transfer timed out")
}

// One bounded batch per helper. Workers only use the existing authenticated
// broker client and never touch the registry or stdout. The coordinator can
// stop waiting at the key deadline even if an OS broker operation stalls;
// the lock owner then commits successful results without joining slow workers.
#[cfg(any(windows, test))]
fn read_key_batch(identities: Vec<(String, u32)>, deadline: Instant,
    read_key: impl Fn(&str, u32, Instant) -> KeyResult + Send + Sync + 'static) -> Vec<KeyResult> {
    let count = identities.len();
    let identities = Arc::new(identities);
    let next = Arc::new(AtomicUsize::new(0));
    let reader = Arc::new(read_key);
    let (sender, receiver) = mpsc::channel();
    if Instant::now() < deadline {
        for _ in 0..count.min(KEY_WORKERS) {
            let (identities, next, reader, sender) = (identities.clone(), next.clone(), reader.clone(), sender.clone());
            // A failed worker creation simply leaves remaining keys unavailable.
            let _ = std::thread::Builder::new().spawn(move || {
                while Instant::now() < deadline {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some((id, pid)) = identities.get(index) else { break };
                    let result = reader(id, *pid, deadline);
                    // A late key is dropped (and wiped) rather than extending the deadline.
                    if Instant::now() >= deadline || sender.send((index, result)).is_err() { break; }
                }
            });
        }
    }
    drop(sender);
    let mut results: Vec<Option<KeyResult>> = std::iter::repeat_with(|| None).take(count).collect();
    for _ in 0..count {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break; }
        match receiver.recv_timeout(remaining) {
            Ok((index, result)) => results[index] = Some(result),
            Err(_) => break,
        }
    }
    // Drain already-completed results that raced the deadline notification.
    for (index, result) in receiver.try_iter() { results[index] = Some(result); }
    results.into_iter().map(|result| result.unwrap_or_else(|| Err(key_timeout()))).collect()
}

#[cfg(any(windows, test))]
fn save_with_io(path: &Path, input: &mut impl Read, output: &mut impl Write,
    read_key: impl Fn(&str, u32, Instant) -> KeyResult + Send + Sync + 'static) -> io::Result<()> {
    let mut op = [0u8; 1];
    if input.read(&mut op)? == 0 { return Ok(()); }
    if op[0] == b'K' {
        let mut header = [0u8; 12];
        input.read_exact(&mut header)?;
        let count = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        if count == 0 || count > MAX_BATCH_KEYS { return Err(io::Error::from(io::ErrorKind::InvalidData)); }
        let cutoff = u64::from_le_bytes(header[4..].try_into().unwrap());
        let mut identities = Vec::with_capacity(count);
        for _ in 0..count {
            let mut identity = [0u8; 40];
            input.read_exact(&mut identity)?;
            let id = std::str::from_utf8(&identity[..36]).map_err(|_| io::ErrorKind::InvalidData)?;
            let pid = u32::from_le_bytes(identity[36..].try_into().unwrap());
            if !crate::sessions::registry_key::valid_session_id(id) || pid == 0 {
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
            identities.push((id.to_owned(), pid));
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(io::Error::other)?.as_millis() as u64;
        let deadline = Instant::now() + Duration::from_millis(cutoff.saturating_sub(now).min(5000));
        for result in read_key_batch(identities, deadline, read_key) {
            match result {
                Ok(key) => write_key_reply(output, 0, &key.bytes)?,
                Err(error) => {
                    let diagnostic = error.to_string();
                    let bytes = diagnostic.as_bytes();
                    write_key_reply(output, 1, &bytes[..bytes.len().min(4095)])?;
                }
            }
        }
        if input.read(&mut op)? == 0 { return Ok(()); }
    }
    if op[0] == b'L' { hold_with_io(path, input, output) }
    else { Err(io::Error::from(io::ErrorKind::InvalidData)) }
}

#[cfg(any(windows, test))]
fn write_key_reply(output: &mut impl Write, status: u8, body: &[u8]) -> io::Result<()> {
    output.write_all(&((body.len() + 1) as u32).to_le_bytes())?;
    output.write_all(&[status])?;
    output.write_all(body)?;
    output.flush()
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
    fn combined_replay_helper_reads_key_and_commits_with_one_lock_owner() {
        let name: String = crate::protocol::secure_server_nonce().unwrap()[..16]
            .iter().map(|byte| format!("{byte:02x}")).collect();
        let registry = std::env::temp_dir().join(format!("r-console-combined-{name}.json"));
        let lock = registry.with_extension("json.lock");
        std::fs::write(&registry, b"previous").unwrap();
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let mut input = batch_request(1, 3000);
        input.extend_from_slice(id.as_bytes());
        input.extend_from_slice(&42u32.to_le_bytes());
        input.extend_from_slice(b"LD");
        let mut response = Vec::new();
        save_with_io(&lock, &mut input.as_slice(), &mut response, move |found, pid, _deadline| {
            assert_eq!(found, id);
            assert_eq!(pid, 42);
            Ok(crate::sessions::registry_key::Key { bytes: [7; 32] })
        }).unwrap();
        assert_eq!(&response[..5], &[33, 0, 0, 0, 0]);
        assert_eq!(&response[5..37], &[7; 32]);
        assert_eq!(&response[37..], b"locked\ncommitted\n");
        assert!(!registry.exists());
        drop(acquire(&lock).unwrap());
        std::fs::remove_file(lock).unwrap();
    }

    fn batch_request(count: u32, budget_ms: u64) -> Vec<u8> {
        let cutoff = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 + budget_ms;
        let mut input = vec![b'K'];
        input.extend_from_slice(&count.to_le_bytes());
        input.extend_from_slice(&cutoff.to_le_bytes());
        input
    }

    #[test]
    fn slow_brokers_cannot_prevent_the_healthy_key_and_commit() {
        let name: String = crate::protocol::secure_server_nonce().unwrap()[..16]
            .iter().map(|byte| format!("{byte:02x}")).collect();
        let registry = std::env::temp_dir().join(format!("r-console-batch-{name}.json"));
        let lock = registry.with_extension("json.lock");
        std::fs::write(&registry, b"previous").unwrap();
        let mut input = batch_request(4, 1000);
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        for pid in 1..=4u32 {
            input.extend_from_slice(id.as_bytes());
            input.extend_from_slice(&pid.to_le_bytes());
        }
        input.extend_from_slice(b"LD");
        let start = Instant::now();
        let mut response = Vec::new();
        save_with_io(&lock, &mut input.as_slice(), &mut response, |_id, pid, _deadline| {
            if pid < 4 {
                // Simulate an OS operation which does not honor its deadline.
                std::thread::sleep(Duration::from_secs(3));
                return Err(key_timeout());
            }
            Ok(crate::sessions::registry_key::Key { bytes: [7; 32] })
        }).unwrap();
        assert!(start.elapsed() < Duration::from_millis(2800), "commit must not join stalled workers");
        let mut offset = 0;
        for pid in 1..=4 {
            let length = u32::from_le_bytes(response[offset..offset + 4].try_into().unwrap()) as usize;
            let reply = &response[offset + 4..offset + 4 + length];
            if pid < 4 {
                assert_eq!(reply[0], 1);
                assert_eq!(&reply[1..], b"session key transfer timed out");
            } else {
                assert_eq!(reply[0], 0);
                assert_eq!(&reply[1..], &[7; 32]);
            }
            offset += 4 + length;
        }
        assert_eq!(&response[offset..], b"locked\ncommitted\n");
        assert!(!registry.exists());
        drop(acquire(&lock).unwrap());
        std::fs::remove_file(lock).unwrap();
    }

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
