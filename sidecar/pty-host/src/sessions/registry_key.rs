//! A session-lifetime key, disclosed only through an OS-protected local endpoint.
//! The endpoint name is public; no authentication credential or key is written to disk.
use std::io;
use std::sync::{Arc, atomic::{AtomicBool, AtomicU16, Ordering}};
use std::thread::{self, JoinHandle};
use std::time::Duration;

static CONNECTION_PORT: AtomicU16 = AtomicU16::new(0);

pub(crate) fn publish_connection(port: u16) { CONNECTION_PORT.store(port, Ordering::Release); }

pub(crate) fn connection_json(id: &str, port: u16) -> String {
    format!("{{\"sessionId\":\"{id}\",\"pid\":{},\"port\":{port},\"protocolVersion\":{},\"runtimeVersion\":\"{}\"}}",
        std::process::id(), crate::protocol::PROTOCOL_VERSION, env!("CARGO_PKG_VERSION"))
}

fn connection_reply(id: &str) -> Vec<u8> {
    let port = CONNECTION_PORT.load(Ordering::Acquire);
    let body = if port == 0 { String::new() } else { connection_json(id, port) };
    let mut response = b"RCI1".to_vec();
    response.extend_from_slice(&std::process::id().to_le_bytes());
    response.push(if port == 0 { 1 } else { 0 });
    response.extend_from_slice(&(body.len() as u32).to_le_bytes());
    response.extend_from_slice(body.as_bytes());
    response
}

pub(crate) struct Key { pub(crate) bytes: [u8; 32] }
impl Drop for Key {
    fn drop(&mut self) {
        for byte in &mut self.bytes { unsafe { std::ptr::write_volatile(byte, 0) }; }
        std::sync::atomic::compiler_fence(Ordering::SeqCst);
    }
}

#[cfg(unix)]
struct ExitEndpoint {
    path: std::path::PathBuf,
    owner_pid: u32,
    device: u64,
    inode: u64,
}

#[cfg(unix)]
impl ExitEndpoint {
    fn remove(&self) {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        // Forked R children inherit exit handlers but must leave their parent's broker alone.
        if self.owner_pid != std::process::id() { return; }
        if let Ok(current) = std::fs::symlink_metadata(&self.path) {
            if current.file_type().is_socket() && current.dev() == self.device && current.ino() == self.inode {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(unix)]
static EXIT_ENDPOINTS: std::sync::Mutex<Vec<ExitEndpoint>> = std::sync::Mutex::new(Vec::new());
#[cfg(unix)]
static EXIT_HOOK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

#[cfg(unix)]
extern "C" fn remove_exit_endpoints() {
    if let Ok(endpoints) = EXIT_ENDPOINTS.lock() {
        for endpoint in endpoints.iter() { endpoint.remove(); }
    }
}

#[cfg(unix)]
fn register_exit_endpoint(path: &std::path::Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    // R may call exit() from its main loop, bypassing Rust stack destructors.
    if !*EXIT_HOOK.get_or_init(|| unsafe { libc::atexit(remove_exit_endpoints) == 0 }) {
        return Err(io::Error::other("could not register broker exit cleanup"));
    }
    let metadata = std::fs::symlink_metadata(path)?;
    EXIT_ENDPOINTS.lock().map_err(|_| io::Error::other("broker cleanup registry unavailable"))?
        .push(ExitEndpoint { path: path.to_path_buf(), owner_pid: std::process::id(),
            device: metadata.dev(), inode: metadata.ino() });
    Ok(())
}

#[cfg(unix)]
fn remove_registered_endpoint(path: &std::path::Path) {
    if let Ok(mut endpoints) = EXIT_ENDPOINTS.lock() {
        endpoints.retain(|endpoint| {
            if endpoint.path != path || endpoint.owner_pid != std::process::id() { return true; }
            endpoint.remove();
            false
        });
    }
}

pub(crate) struct Broker {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    #[cfg(unix)]
    endpoint: std::path::PathBuf,
    #[cfg(all(test, windows))]
    pub(crate) accepted: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(all(test, windows))]
    pub(crate) single_request: Arc<AtomicBool>,
}

impl Drop for Broker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() { let _ = thread.join(); }
        #[cfg(unix)]
        remove_registered_endpoint(&self.endpoint);
    }
}

pub(crate) fn valid_session_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, b)| {
        if [8, 13, 18, 23].contains(&i) { b == b'-' }
        else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) }
    })
}

pub(crate) const MAX_RECORD_BYTES: usize = 64 * 1024;

fn valid_request(request: &[u8; 37]) -> bool {
    ([b"RCK1".as_slice(), b"RCA1".as_slice(), b"RCI1".as_slice()].contains(&&request[..4]) && request[4..].iter().all(|value| *value == 0)) ||
        ([b"RCG3".as_slice(), b"RCP3".as_slice()].contains(&&request[..4]) && request[36] == 0)
}

#[derive(Default)]
struct ReconnectRecord { scope: Option<[u8; 32]>, bytes: Vec<u8> }
impl Drop for ReconnectRecord {
    fn drop(&mut self) {
        for byte in &mut self.bytes { unsafe { std::ptr::write_volatile(byte, 0) }; }
        std::sync::atomic::compiler_fence(Ordering::SeqCst);
    }
}

impl ReconnectRecord {
    fn response(&mut self, request: &[u8; 37], mut incoming: Vec<u8>) -> Vec<u8> {
        let scope: [u8; 32] = request[4..36].try_into().unwrap();
        let put = &request[..4] == b"RCP3";
        let allowed = match self.scope {
            None => put && !incoming.is_empty() && incoming.len() <= MAX_RECORD_BYTES,
            Some(saved) => saved == scope && (!put || self.bytes == incoming),
        };
        if allowed && put && self.scope.is_none() {
            self.scope = Some(scope);
            self.bytes = std::mem::take(&mut incoming);
        }
        incoming.fill(0);
        let body = if allowed && !put { self.bytes.as_slice() } else { &[] };
        let mut response = Vec::with_capacity(13 + body.len());
        response.extend_from_slice(&request[..4]);
        response.extend_from_slice(&std::process::id().to_le_bytes());
        response.push(if allowed { 0 } else { 1 });
        response.extend_from_slice(&(body.len() as u32).to_le_bytes());
        response.extend_from_slice(body);
        response
    }
}

fn reply(key: &Key) -> [u8; 41] {
    let mut response = [0; 41];
    response[..4].copy_from_slice(b"RCK1");
    response[4..8].copy_from_slice(&std::process::id().to_le_bytes());
    response[9..].copy_from_slice(&key.bytes);
    response
}

fn secret_reply(request: &[u8; 37], key: &Key, credential: Option<&Key>) -> Vec<u8> {
    if &request[..4] == b"RCK1" { return reply(key).to_vec(); }
    let mut response = reply(credential.unwrap_or(&Key { bytes: [0; 32] })).to_vec();
    response[..4].copy_from_slice(b"RCA1");
    if credential.is_none() { response[8] = 1; }
    response
}

pub(crate) fn start(id: &str) -> io::Result<Broker> {
    if !valid_session_id(id) { return Err(io::Error::other("invalid registry key session identifier")); }
    let key = Key { bytes: crate::protocol::secure_server_nonce()? };
    let credential = std::env::var("VSC_R_BACKEND_AUTH_TOKEN").ok().and_then(|token| {
        if token.len() != 64 { return None; }
        let mut bytes = [0; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(token.get(i * 2..i * 2 + 2)?, 16).ok()?;
        }
        Some(Key { bytes })
    });
    platform_start(id, key, credential)
}

#[cfg(target_os = "macos")]
fn account_key_base() -> io::Result<std::path::PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let size = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, std::ptr::null_mut(), 0) };
    if size == 0 { return Err(io::Error::last_os_error()); }
    let mut bytes = vec![0u8; size];
    let written = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, bytes.as_mut_ptr().cast(), size) };
    if written == 0 || written > size { return Err(io::Error::other("per-user temporary directory unavailable")); }
    Ok(std::path::PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..written - 1])))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn account_key_base() -> io::Result<std::path::PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    let mut capacity = 1024;
    loop {
        let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut bytes = vec![0u8; capacity];
        let mut found = std::ptr::null_mut();
        let error = unsafe { libc::getpwuid_r(libc::geteuid(), entry.as_mut_ptr(),
            bytes.as_mut_ptr().cast(), bytes.len(), &mut found) };
        if error == libc::ERANGE && capacity < 1024 * 1024 { capacity *= 2; continue; }
        if error != 0 { return Err(io::Error::from_raw_os_error(error)); }
        if found.is_null() { return Err(io::Error::other("current account has no home directory")); }
        let entry = unsafe { entry.assume_init() };
        if entry.pw_dir.is_null() { return Err(io::Error::other("current account has no home directory")); }
        let home = unsafe { CStr::from_ptr(entry.pw_dir) };
        return Ok(std::path::PathBuf::from(std::ffi::OsStr::from_bytes(home.to_bytes())));
    }
}

#[cfg(unix)]
fn private_directory(home: &std::path::Path) -> io::Result<std::path::PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let uid = unsafe { libc::geteuid() };
    let home = std::fs::canonicalize(home)?;
    for directory in home.ancestors() {
        let stat = std::fs::symlink_metadata(directory)?;
        let owner = if directory == home { stat.uid() == uid } else { stat.uid() == uid || stat.uid() == 0 };
        let protected = stat.mode() & 0o022 == 0 ||
            (directory != home && stat.uid() == 0 && stat.mode() & 0o1000 != 0);
        if !stat.is_dir() || !owner || !protected {
            return Err(io::Error::other("session key home is not protected from other users"));
        }
    }
    let directory = home.join(".r-console");
    match std::fs::DirBuilder::new().mode(0o700).create(&directory) {
        Ok(()) => {},
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {},
        Err(error) => return Err(error),
    }
    let metadata = std::fs::symlink_metadata(&directory)?;
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(io::Error::other("registry key directory is not private to this user"));
    }
    Ok(directory)
}

#[cfg(unix)]
fn bind_private_listener(endpoint: &std::path::Path) -> io::Result<std::os::unix::net::UnixListener> {
    use std::os::unix::{fs::PermissionsExt, net::UnixListener};
    #[cfg(target_os = "linux")]
    let directory_handle = {
        use std::os::unix::{ffi::OsStrExt, fs::{MetadataExt, OpenOptionsExt}};
        // Linux pathname sockets reserve one of their 108 bytes for NUL.
        // A held descriptor gives long account paths a short, private alias.
        if endpoint.as_os_str().as_bytes().len() >= 108 {
            let directory = std::fs::OpenOptions::new().read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(endpoint.parent().ok_or_else(|| io::Error::other("missing socket directory"))?)?;
            let metadata = directory.metadata()?;
            if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
                return Err(io::Error::other("registry key directory is not private to this user"));
            }
            Some(directory)
        } else { None }
    };
    #[cfg(target_os = "linux")]
    let bind_path = {
        use std::os::fd::AsRawFd;
        match &directory_handle {
            Some(directory) => std::path::PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()))
                .join(endpoint.file_name().ok_or_else(|| io::Error::other("missing socket name"))?),
            None => endpoint.to_path_buf(),
        }
    };
    #[cfg(not(target_os = "linux"))]
    let bind_path = endpoint.to_path_buf();
    let listener = UnixListener::bind(&bind_path)?;
    if let Err(error) = std::fs::set_permissions(&bind_path, std::fs::Permissions::from_mode(0o600))
        .and_then(|()| listener.set_nonblocking(true)) {
        let _ = std::fs::remove_file(&bind_path);
        return Err(error);
    }
    Ok(listener)
}

#[cfg(unix)]
fn bind_session_listener(
    id: &str,
    bases: impl IntoIterator<Item = io::Result<std::path::PathBuf>>,
) -> io::Result<(std::path::PathBuf, std::os::unix::net::UnixListener)> {
    let mut failure = io::Error::other("no secure session key location available");
    for base in bases {
        let result = base.and_then(|base| private_directory(&base)).and_then(|directory| {
            let endpoint = directory.join(id.replace('-', ""));
            bind_private_listener(&endpoint).map(|listener| (endpoint, listener))
        });
        match result {
            Ok(bound) => return Ok(bound),
            Err(error) => failure = error,
        }
    }
    Err(failure)
}

#[cfg(unix)]
fn read_bounded(stream: &mut std::os::unix::net::UnixStream, bytes: &mut [u8],
    stopped: &AtomicBool, deadline: std::time::Instant) -> bool {
    use std::io::Read;
    let mut count = 0;
    while count < bytes.len() && std::time::Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
        match stream.read(&mut bytes[count..]) {
            Ok(0) => return false,
            Ok(read) => count += read,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(2)),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
            Err(_) => return false,
        }
    }
    count == bytes.len()
}

#[cfg(unix)]
fn platform_start(id: &str, key: Key, credential: Option<Key>) -> io::Result<Broker> {
    use std::io::Write;
    use std::time::Instant;
    let bases = std::iter::once_with(account_key_base);
    #[cfg(target_os = "linux")]
    let bases = std::iter::once(Ok(std::path::PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() }))))
        .chain(bases);
    let (endpoint, listener) = bind_session_listener(id, bases)?;
    if let Err(error) = register_exit_endpoint(&endpoint) {
        let _ = std::fs::remove_file(&endpoint);
        return Err(error);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = Arc::clone(&stop);
    let id = id.to_owned();
    let thread = thread::spawn(move || {
        let mut record = ReconnectRecord::default();
        while !stopped.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    if stream.set_nonblocking(true).is_err() { continue; }
                    let deadline = Instant::now() + Duration::from_millis(500);
                    let mut request = [0; 37];
                    if !read_bounded(&mut stream, &mut request, &stopped, deadline) || !valid_request(&request) { continue; }
                    let deadline = Instant::now() + Duration::from_secs(1);
                    let mut incoming = Vec::new();
                    if &request[..4] == b"RCP3" {
                        let mut length = [0; 4];
                        if !read_bounded(&mut stream, &mut length, &stopped, deadline) { continue; }
                        let length = u32::from_le_bytes(length) as usize;
                        if length == 0 || length > MAX_RECORD_BYTES { continue; }
                        incoming.resize(length, 0);
                        if !read_bounded(&mut stream, &mut incoming, &stopped, deadline) { incoming.fill(0); continue; }
                    }
                    let mut response = if &request[..4] == b"RCK1" || &request[..4] == b"RCA1" { secret_reply(&request, &key, credential.as_ref()) }
                        else if &request[..4] == b"RCI1" { connection_reply(&id) }
                        else { record.response(&request, incoming) };
                    let deadline = Instant::now() + Duration::from_secs(1);
                    let mut sent = 0;
                    while sent < response.len() && Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
                        match stream.write(&response[sent..]) {
                            Ok(0) => break,
                            Ok(count) => sent += count,
                            Err(error) if error.kind() == io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(2)),
                            Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
                            Err(_) => break,
                        }
                    }
                    response.fill(0);
                },
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(10)),
                Err(_) => break,
            }
        }
    });
    Ok(Broker { stop, thread: Some(thread), endpoint })
}

#[cfg(windows)]
fn platform_start(id: &str, key: Key, credential: Option<Key>) -> io::Result<Broker> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::null_mut;
    use std::time::Instant;
    use windows_sys::Win32::{
        Foundation::{INVALID_HANDLE_VALUE, ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, ERROR_NO_DATA},
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX},
        System::Pipes::{CreateNamedPipeW, ConnectNamedPipe, DisconnectNamedPipe,
            PIPE_TYPE_BYTE, PIPE_READMODE_BYTE, PIPE_NOWAIT, PIPE_REJECT_REMOTE_CLIENTS},
    };
    fn read_exact_pipe(raw: windows_sys::Win32::Foundation::HANDLE, into: &mut [u8],
                       stopped: &AtomicBool, limit: Duration) -> bool {
        use windows_sys::Win32::Storage::FileSystem::ReadFile;
        use std::ptr::null_mut;
        let deadline = std::time::Instant::now() + limit;
        let mut read_total = 0;
        while read_total < into.len() && std::time::Instant::now() < deadline &&
              !stopped.load(Ordering::SeqCst) {
            let mut count = 0;
            let ok = unsafe { ReadFile(raw, into[read_total..].as_mut_ptr(),
                (into.len() - read_total).min(4096) as u32, &mut count, null_mut()) };
            if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_NO_DATA as i32) { return false; }
            read_total += count as usize;
            if count == 0 { thread::sleep(Duration::from_millis(2)); }
        }
        read_total == into.len()
    }
    fn write_all_pipe(raw: windows_sys::Win32::Foundation::HANDLE, bytes: &[u8],
                      stopped: &AtomicBool, limit: Duration) -> bool {
        use windows_sys::Win32::Storage::FileSystem::WriteFile;
        use std::ptr::null_mut;
        let deadline = std::time::Instant::now() + limit;
        let mut sent = 0;
        while sent < bytes.len() && std::time::Instant::now() < deadline &&
              !stopped.load(Ordering::SeqCst) {
            let mut written = 0;
            let ok = unsafe { WriteFile(raw, bytes[sent..].as_ptr(),
                (bytes.len() - sent).min(4096) as u32, &mut written, null_mut()) };
            if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_NO_DATA as i32) { return false; }
            sent += written as usize;
            if written == 0 { thread::sleep(Duration::from_millis(2)); }
        }
        sent == bytes.len()
    }
    let descriptor = crate::sessions::windows_pipe_security::private_pipe_descriptor()?;
    let attributes = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0, bInheritHandle: 0 };
    let name: Vec<u16> = format!(r"\\.\pipe\r-console-key-{id}").encode_utf16().chain(Some(0)).collect();
    let raw = unsafe { CreateNamedPipeW(name.as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, 4096, 4096, 0, &attributes) };
    if raw == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()); }
    let pipe = unsafe { OwnedHandle::from_raw_handle(raw) };
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = Arc::clone(&stop);
    let id = id.to_owned();
    #[cfg(test)]
    let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    #[cfg(test)]
    let accepts = Arc::clone(&accepted);
    #[cfg(test)]
    let single_request = Arc::new(AtomicBool::new(false));
    #[cfg(test)]
    let single = Arc::clone(&single_request);
    let thread = thread::spawn(move || {
        let raw = pipe.as_raw_handle();
        let mut record = ReconnectRecord::default();
        while !stopped.load(Ordering::SeqCst) {
            let connected = unsafe { ConnectNamedPipe(raw, null_mut()) } != 0;
            let error = io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
            // NOWAIT reports success when a disconnected instance starts
            // listening. Only ERROR_PIPE_CONNECTED identifies an actual client.
            if connected || error != ERROR_PIPE_CONNECTED {
                if connected { /* Newly listening. */ }
                else if error == ERROR_NO_DATA { unsafe { DisconnectNamedPipe(raw); } }
                else if error != ERROR_PIPE_LISTENING { break; }
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            #[cfg(test)]
            accepts.fetch_add(1, Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_secs(15);
            while Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
                let remaining = || deadline.saturating_duration_since(Instant::now());
                let mut request = [0; 37];
                if !read_exact_pipe(raw, &mut request, &stopped, remaining()) || !valid_request(&request) { break; }
                let mut incoming = Vec::new();
                if &request[..4] == b"RCP3" {
                    let mut length = [0; 4];
                    if !read_exact_pipe(raw, &mut length, &stopped, remaining()) { break; }
                    let length = u32::from_le_bytes(length) as usize;
                    if length == 0 || length > MAX_RECORD_BYTES { break; }
                    incoming.resize(length, 0);
                    if !read_exact_pipe(raw, &mut incoming, &stopped, remaining()) { incoming.fill(0); break; }
                }
                let mut bytes = if &request[..4] == b"RCK1" || &request[..4] == b"RCA1" { secret_reply(&request, &key, credential.as_ref()) }
                    else if &request[..4] == b"RCI1" { connection_reply(&id) }
                    else { record.response(&request, incoming) };
                let delivered = write_all_pipe(raw, &bytes, &stopped, remaining());
                bytes.fill(0);
                if !delivered { break; }
                let mut ack = [0; 4];
                if !read_exact_pipe(raw, &mut ack, &stopped, remaining()) || &ack != b"RCK1" { break; }
                #[cfg(test)]
                if single.load(Ordering::SeqCst) { break; }
            }
            unsafe { DisconnectNamedPipe(raw); }
        }
        drop(pipe);
    });
    Ok(Broker { stop, thread: Some(thread), #[cfg(test)] accepted, #[cfg(test)] single_request })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_supported_requests_are_accepted() {
        let mut request = [0; 37];
        request[..4].copy_from_slice(b"RCK1");
        assert!(valid_request(&request));
        request[4] = 1;
        assert!(!valid_request(&request));
        for magic in [b"RCG2", b"RCP2", b"RCG1", b"RCP1"] {
            let mut request = [0; 37];
            request[..4].copy_from_slice(magic);
            assert!(!valid_request(&request));
        }
        let response = reply(&Key { bytes: [42; 32] });
        assert_eq!(&response[..4], b"RCK1");
        assert_eq!(&response[9..], &[42; 32]);
    }

    #[test]
    fn replay_keys_and_connection_credentials_are_separate_session_secrets() {
        let key = Key { bytes: [42; 32] };
        let credential = Key { bytes: [17; 32] };
        let mut request = [0; 37];
        request[..4].copy_from_slice(b"RCK1");
        let encrypted = secret_reply(&request, &key, Some(&credential));
        assert_eq!(&encrypted[9..], &key.bytes);
        request[..4].copy_from_slice(b"RCA1");
        assert!(valid_request(&request));
        let authenticated = secret_reply(&request, &key, Some(&credential));
        assert_eq!(&authenticated[..4], b"RCA1");
        assert_eq!(authenticated[8], 0);
        assert_eq!(&authenticated[9..], &credential.bytes);
        assert_ne!(&authenticated[9..], &encrypted[9..]);
        let unavailable = secret_reply(&request, &key, None);
        assert_eq!(unavailable[8], 1);
        assert_eq!(&unavailable[9..], &[0; 32]);
    }

    #[test]
    fn reconnect_record_is_bounded_immutable_and_scope_bound() {
        let mut record = ReconnectRecord::default();
        let mut get = [0; 37];
        get[..4].copy_from_slice(b"RCG3");
        get[4..36].fill(42);
        assert_eq!(record.response(&get, vec![])[8], 1);
        let mut put = get;
        put[..4].copy_from_slice(b"RCP3");
        assert_eq!(record.response(&put, vec![1; MAX_RECORD_BYTES + 1])[8], 1);
        let body = b"runtime-owned credential".to_vec();
        assert_eq!(record.response(&put, body.clone())[8], 0);
        assert_eq!(record.response(&put, body.clone())[8], 0);
        assert_eq!(record.response(&put, b"replacement".to_vec())[8], 1);
        let response = record.response(&get, vec![]);
        assert_eq!(response[8], 0);
        assert_eq!(&response[13..], body.as_slice());
        get[4] ^= 1;
        let response = record.response(&get, vec![]);
        assert_eq!(response[8], 1);
        assert_eq!(response.len(), 13);
        put[4] ^= 1;
        assert_eq!(record.response(&put, body)[8], 1);
    }

    #[test]
    fn endpoint_ids_cannot_select_paths_or_remote_hosts() {
        assert!(valid_session_id("01234567-89ab-cdef-0123-456789abcdef"));
        for id in ["../../other", r"\\server\share", "", "01234567-89ab-cdef-0123-456789abcdeg"] {
            assert!(!valid_session_id(id));
        }
    }
    #[cfg(unix)]
    #[test]
    fn key_directory_requires_a_protected_account_location() {
        use std::os::unix::fs::PermissionsExt;
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let name: String = nonce[..16].iter().map(|b| format!("{b:02x}")).collect();
        let home = std::env::temp_dir().join(format!("key-home-{name}"));
        std::fs::create_dir(&home).unwrap();
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
        let directory = private_directory(&home).unwrap();
        assert_eq!(directory.parent().unwrap(), std::fs::canonicalize(&home).unwrap());
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(private_directory(&home).is_err());
        assert_eq!(std::fs::metadata(&directory).unwrap().permissions().mode() & 0o777, 0o755);
        std::fs::remove_dir(&directory).unwrap();
        std::os::unix::fs::symlink(&home, &directory).unwrap();
        assert!(private_directory(&home).is_err());
        std::fs::remove_file(&directory).unwrap();
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(private_directory(&home).is_err());
        assert!(!directory.exists());
        std::fs::remove_dir(home).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn long_account_paths_bind_private_sockets_without_changing_cwd() {
        use std::io::{Read, Write};
        use std::os::{fd::AsRawFd, unix::{fs::{MetadataExt, PermissionsExt}, net::UnixStream}};
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let name: String = nonce[..8].iter().map(|b| format!("{b:02x}")).collect();
        let parent = std::path::Path::new("/tmp").join(format!("rck-{name}"));
        std::fs::create_dir(&parent).unwrap();
        let parent = std::fs::canonicalize(parent).unwrap();
        let cwd = std::env::current_dir().unwrap();
        let fixed_bytes = parent.as_os_str().len() + 45;
        for name in ["x".repeat(107 - fixed_bytes), "x".repeat(108 - fixed_bytes), "界".repeat(40)] {
            let home = parent.join(name);
            std::fs::create_dir_all(&home).unwrap();
            std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
            let directory = private_directory(&home).unwrap();
            let endpoint = directory.join("0123456789abcdef0123456789abcdef");
            assert!(endpoint.as_os_str().len() >= 107);
            let listener = bind_private_listener(&endpoint).unwrap();
            assert_eq!(std::env::current_dir().unwrap(), cwd);
            assert_eq!(std::fs::metadata(&endpoint).unwrap().mode() & 0o777, 0o600);
            let handle = std::fs::File::open(&directory).unwrap();
            let alias = format!("/proc/self/fd/{}/0123456789abcdef0123456789abcdef", handle.as_raw_fd());
            let mut client = UnixStream::connect(alias).unwrap();
            let (mut peer, _) = listener.accept().unwrap();
            peer.write_all(b"private key transport").unwrap();
            let mut bytes = [0; 21];
            client.read_exact(&mut bytes).unwrap();
            assert_eq!(&bytes, b"private key transport");
            drop(listener);
            std::fs::remove_file(endpoint).unwrap();
            if directory.as_os_str().len() + 33 >= 108 {
                std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o755)).unwrap();
                assert!(bind_private_listener(&directory.join("0123456789abcdef0123456789abcdef")).is_err());
                std::fs::remove_dir(&directory).unwrap();
                std::os::unix::fs::symlink(&home, &directory).unwrap();
                assert!(bind_private_listener(&directory.join("0123456789abcdef0123456789abcdef")).is_err());
                std::fs::remove_file(directory).unwrap();
            }
        }
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn socket_binding_falls_back_without_repairing_rejected_directories() {
        use std::os::unix::fs::PermissionsExt;
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let name: String = nonce[..8].iter().map(|b| format!("{b:02x}")).collect();
        let parent = std::path::Path::new("/tmp").join(format!("rck-fallback-{name}"));
        let rejected = parent.join("rejected");
        let usable = parent.join("usable");
        std::fs::create_dir_all(&rejected).unwrap();
        std::fs::create_dir_all(&usable).unwrap();
        std::fs::set_permissions(&rejected, std::fs::Permissions::from_mode(0o777)).unwrap();
        std::fs::set_permissions(&usable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        // Simulate a missing OS location followed by an unsafe base and a valid base.
        let (endpoint, listener) = bind_session_listener(id, [
            Err(io::Error::from(io::ErrorKind::NotFound)), Ok(rejected.clone()), Ok(usable.clone()),
        ]).unwrap();
        assert!(endpoint.starts_with(std::fs::canonicalize(&usable).unwrap()));
        assert!(!rejected.join(".r-console").exists());
        assert_eq!(std::fs::metadata(&rejected).unwrap().permissions().mode() & 0o777, 0o777);
        drop(listener);
        std::fs::remove_file(&endpoint).unwrap();
        // A pre-existing socket pathname must also leave the rejected file intact.
        std::fs::write(&endpoint, b"occupied").unwrap();
        assert!(bind_session_listener(id, [Ok(rejected), Ok(usable)]).is_err());
        assert_eq!(std::fs::read(&endpoint).unwrap(), b"occupied");
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn process_exit_removes_broker_without_rust_destructors() {
        const MARKER: &str = "R_CONSOLE_TEST_EXIT_MARKER";
        if let Ok(marker) = std::env::var(MARKER) {
            let id = std::env::var("R_CONSOLE_TEST_EXIT_ID").unwrap();
            let broker = start(&id).unwrap();
            std::fs::write(marker, broker.endpoint.to_str().unwrap()).unwrap();
            // The same C exit path used by embedded R skips the Broker destructor.
            unsafe { libc::exit(0); }
        }
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = nonce[..16].iter().map(|b| format!("{b:02x}")).collect();
        let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let marker = std::env::temp_dir().join(format!("r-console-exit-{id}"));
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "sessions::registry_key::tests::process_exit_removes_broker_without_rust_destructors"])
            .env(MARKER, &marker).env("R_CONSOLE_TEST_EXIT_ID", id).status().unwrap();
        let endpoint = std::fs::read_to_string(&marker).unwrap();
        std::fs::remove_file(marker).unwrap();
        assert!(status.success());
        assert!(!std::path::Path::new(&endpoint).exists());
    }

    #[cfg(unix)]
    #[test]
    fn exit_cleanup_preserves_parent_broker_and_replaced_paths() {
        use std::os::unix::fs::MetadataExt;
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = nonce[..16].iter().map(|b| format!("{b:02x}")).collect();
        let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let broker = start(&id).unwrap();
        let metadata = std::fs::symlink_metadata(&broker.endpoint).unwrap();
        let mut cleanup = ExitEndpoint { path: broker.endpoint.clone(), owner_pid: std::process::id() + 1,
            device: metadata.dev(), inode: metadata.ino() };
        cleanup.remove();
        assert!(broker.endpoint.exists(), "a forked child cannot remove its parent's endpoint");
        std::fs::remove_file(&broker.endpoint).unwrap();
        std::fs::write(&broker.endpoint, "replacement").unwrap();
        cleanup.owner_pid = std::process::id();
        cleanup.remove();
        assert_eq!(std::fs::read_to_string(&broker.endpoint).unwrap(), "replacement");
        let endpoint = broker.endpoint.clone();
        drop(broker);
        assert_eq!(std::fs::read_to_string(&endpoint).unwrap(), "replacement");
        std::fs::remove_file(endpoint).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn private_endpoint_retains_one_key_and_removes_it_on_shutdown() {
        use std::io::{Read, Write};
        use std::os::unix::{fs::MetadataExt, net::UnixStream};
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = nonce[..16].iter().map(|b| format!("{b:02x}")).collect();
        let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let broker = start(&id).unwrap();
        assert_eq!(std::fs::metadata(&broker.endpoint).unwrap().mode() & 0o777, 0o600);
        let read = |endpoint: &std::path::Path| {
            let mut bytes = [0; 41];
            let mut stream = UnixStream::connect(endpoint).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let mut request = [0; 37];
            request[..4].copy_from_slice(b"RCK1");
            stream.write_all(&request).unwrap();
            stream.read_exact(&mut bytes).unwrap();
            bytes
        };
        let first = read(&broker.endpoint);
        assert_eq!(&first[..4], b"RCK1");
        assert_eq!(first, read(&broker.endpoint));
        let mut other_id = id.clone();
        other_id.replace_range(..1, if id.starts_with('a') { "b" } else { "a" });
        let other = start(&other_id).unwrap();
        assert_ne!(&first[9..], &read(&other.endpoint)[9..]);
        // A client which sends no request cannot hold the broker indefinitely.
        let _stalled = UnixStream::connect(&broker.endpoint).unwrap();
        assert_eq!(first, read(&broker.endpoint));
        let endpoint = broker.endpoint.clone();
        drop(broker);
        assert!(!endpoint.exists());
    }
}
