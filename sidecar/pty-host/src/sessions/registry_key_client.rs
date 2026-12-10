//! Authenticate the connected Windows pipe using kernel process and token data.
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, ERROR_NO_DATA,
        GENERIC_READ, GENERIC_WRITE},
    Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
    Storage::FileSystem::{CreateFileW, ReadFile, WriteFile, OPEN_EXISTING,
        SECURITY_SQOS_PRESENT, SECURITY_IDENTIFICATION},
    System::{
        Pipes::{GetNamedPipeServerProcessId, SetNamedPipeHandleState, PIPE_READMODE_BYTE, PIPE_NOWAIT},
        Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

fn token_user(process: HANDLE) -> io::Result<Vec<usize>> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut bytes = 0;
    unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut bytes); }
    if bytes == 0 { return Err(io::Error::last_os_error()); }
    let mut buffer = vec![0usize; (bytes as usize).div_ceil(std::mem::size_of::<usize>())];
    if unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser,
        buffer.as_mut_ptr().cast(), bytes, &mut bytes) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(buffer)
}

fn verify_server(pipe: HANDLE, expected_pid: u32) -> io::Result<(OwnedHandle, u32)> {
    let mut actual_pid = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe, &mut actual_pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if (expected_pid != 0 && actual_pid != expected_pid) || actual_pid == 0 {
        return Err(io::Error::other("session key pipe belongs to a different process"));
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, actual_pid) };
    if process.is_null() { return Err(io::Error::last_os_error()); }
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    let server = token_user(process.as_raw_handle())?;
    let client = token_user(unsafe { GetCurrentProcess() })?;
    verify_user(&server, &client)?;
    // Hold the process object while reading the key, preventing PID reuse.
    Ok((process, actual_pid))
}

fn verify_user(server: &[usize], client: &[usize]) -> io::Result<()> {
    let same_user = unsafe {
        EqualSid((*server.as_ptr().cast::<TOKEN_USER>()).User.Sid,
            (*client.as_ptr().cast::<TOKEN_USER>()).User.Sid) != 0
    };
    if !same_user { return Err(io::Error::other("session key pipe belongs to a different user")); }
    Ok(())
}

fn transfer(pipe: HANDLE, bytes: &mut [u8], read: bool, deadline: Instant) -> io::Result<()> {
    let mut count = 0;
    while count < bytes.len() {
        if Instant::now() >= deadline { return Err(io::Error::new(io::ErrorKind::TimedOut, "session key transfer timed out")); }
        let mut completed = 0;
        let ok = unsafe {
            if read { ReadFile(pipe, bytes[count..].as_mut_ptr(), (bytes.len() - count).min(4096) as u32, &mut completed, null_mut()) }
            else { WriteFile(pipe, bytes[count..].as_ptr(), (bytes.len() - count).min(4096) as u32, &mut completed, null_mut()) }
        };
        if ok == 0 {
            let error = io::Error::last_os_error();
            if !read || error.raw_os_error() != Some(ERROR_NO_DATA as i32) { return Err(error); }
        }
        count += completed as usize;
        if completed == 0 { std::thread::sleep(Duration::from_millis(2)); }
    }
    Ok(())
}

fn exchange(id: &str, pid: u32, request: &mut [u8], is_key: bool) -> io::Result<Vec<u8>> {
    exchange_until(id, pid, request, is_key, Instant::now() + Duration::from_secs(3))
}

fn exchange_until(id: &str, pid: u32, request: &mut [u8], is_key: bool, deadline: Instant) -> io::Result<Vec<u8>> {
    if !crate::sessions::registry_key::valid_session_id(id) || (pid == 0 && &request[..4] != b"RCI1") {
        return Err(io::Error::other("invalid session key identity"));
    }
    let mut connection = BrokerConnection::open(id, pid, deadline, &request[..4] == b"RCG3")?;
    connection.exchange(request, is_key)
}

pub(crate) struct BrokerConnection {
    pipe: OwnedHandle,
    _server: OwnedHandle,
    pub(crate) pid: u32,
    id: String,
    deadline: Instant,
    completed: bool,
}

impl BrokerConnection {
    pub(crate) fn open(id: &str, pid: u32, deadline: Instant, discovery: bool) -> io::Result<Self> {
        if !crate::sessions::registry_key::valid_session_id(id) {
            return Err(io::Error::other("invalid session key identity"));
        }
        let name: Vec<u16> = format!(r"\\.\pipe\r-console-key-{id}").encode_utf16().chain(Some(0)).collect();
        let pipe = loop {
            if Instant::now() >= deadline {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "session key transfer timed out"));
            }
            // Identification lets the server inspect our identity without impersonating us.
            let raw = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, null(), OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, null_mut()) };
            if raw != INVALID_HANDLE_VALUE { break unsafe { OwnedHandle::from_raw_handle(raw) }; }
            let error = io::Error::last_os_error();
            let missing_discovery = discovery && error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32);
            if missing_discovery || Instant::now() >= deadline || ![ERROR_FILE_NOT_FOUND as i32, ERROR_PIPE_BUSY as i32]
                .contains(&error.raw_os_error().unwrap_or(0)) { return Err(error); }
            std::thread::sleep(Duration::from_millis(20));
        };
        let raw = pipe.as_raw_handle();
        let (server, pid) = verify_server(raw, pid)?;
        let mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
        if unsafe { SetNamedPipeHandleState(raw, &mode, null(), null()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { pipe, _server: server, pid, id: id.to_owned(), deadline, completed: false })
    }

    pub(crate) fn exchange(&mut self, request: &mut [u8], is_key: bool) -> io::Result<Vec<u8>> {
        let result = self.exchange_once(request, is_key);
        // Older running runtimes close after each acknowledged response.
        if self.completed && result.as_ref().err().is_some_and(|error|
            matches!(error.raw_os_error(), Some(109 | 232 | 233))) {
            let replacement = Self::open(&self.id, self.pid, self.deadline, false)?;
            *self = replacement;
            return self.exchange(request, is_key);
        }
        if result.is_ok() { self.completed = true; }
        result
    }

    fn exchange_once(&self, request: &mut [u8], is_key: bool) -> io::Result<Vec<u8>> {
        let raw = self.pipe.as_raw_handle();
        let (pid, deadline) = (self.pid, self.deadline);
        transfer(raw, request, false, deadline)?;
        let mut header = vec![0u8; if is_key { 9 } else { 13 }];
        transfer(raw, &mut header, true, deadline)?;
        if header[..4] != request[..4] || u32::from_le_bytes(header[4..8].try_into().unwrap()) != pid {
            return Err(io::Error::other("invalid session broker response"));
        }
        let length = if is_key { 32 } else { u32::from_le_bytes(header[9..13].try_into().unwrap()) as usize };
        if length > crate::sessions::registry_key::MAX_RECORD_BYTES { return Err(io::Error::other("session record too large")); }
        let mut response = vec![0; length];
        let result = transfer(raw, &mut response, true, deadline).and_then(|()| {
            let mut ack = *b"RCK1";
            transfer(raw, &mut ack, false, deadline)
        });
        if let Err(error) = result { response.fill(0); return Err(error); }
        if header[8] != 0 { response.fill(0); return Err(io::Error::other("session record is unavailable in this scope")); }
        Ok(response)
    }
}

pub(crate) fn connection(id: &str, pid: u32) -> io::Result<()> {
    use std::io::Write;
    let mut request = [0; 37];
    request[..4].copy_from_slice(b"RCI1");
    let response = exchange(id, pid, &mut request, false)?;
    std::io::stdout().lock().write_all(&response)
}

pub(crate) fn read(id: &str, pid: u32) -> io::Result<crate::sessions::registry_key::Key> {
    read_secret(id, pid, b"RCK1")
}

pub(crate) fn read_secret(id: &str, pid: u32, magic: &[u8; 4]) -> io::Result<crate::sessions::registry_key::Key> {
    read_secret_until(id, pid, magic, Instant::now() + Duration::from_secs(3))
}

pub(crate) fn read_until(id: &str, pid: u32, deadline: Instant) -> io::Result<crate::sessions::registry_key::Key> {
    read_secret_until(id, pid, b"RCK1", deadline.min(Instant::now() + Duration::from_secs(3)))
}

fn read_secret_until(id: &str, pid: u32, magic: &[u8; 4], deadline: Instant) -> io::Result<crate::sessions::registry_key::Key> {
    let mut request = [0; 37];
    request[..4].copy_from_slice(magic);
    let mut response = exchange_until(id, pid, &mut request, true, deadline)?;
    let key = crate::sessions::registry_key::Key { bytes: response.as_slice().try_into().unwrap() };
    response.fill(0);
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_id() -> String {
        let nonce = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = nonce[..16].iter().map(|byte| format!("{byte:02x}")).collect();
        format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
    }

    #[test]
    fn successive_requests_reuse_one_verified_connection_and_legacy_runtimes_reconnect() {
        use std::sync::atomic::Ordering;
        for legacy in [false, true] {
            let id = session_id();
            let broker = crate::sessions::registry_key::start(&id).unwrap();
            broker.single_request.store(legacy, Ordering::SeqCst);
            let mut connection = BrokerConnection::open(&id, std::process::id(), Instant::now() + Duration::from_secs(15), false).unwrap();
            let mut put = vec![0; 41]; put[..4].copy_from_slice(b"RCP3");
            put[37..41].copy_from_slice(&2u32.to_le_bytes()); put.extend_from_slice(&[42, 43]);
            assert!(connection.exchange(&mut put, false).unwrap().is_empty());
            let mut get = [0; 37]; get[..4].copy_from_slice(b"RCG3");
            assert_eq!(connection.exchange(&mut get, false).unwrap(), [42, 43]);
            get[..4].copy_from_slice(b"RCK1");
            let mut key = connection.exchange(&mut get, true).unwrap();
            assert_eq!(key.len(), 32); key.fill(0);
            assert_eq!(broker.accepted.load(Ordering::SeqCst), if legacy { 3 } else { 1 });
        }
    }

    #[test]
    fn connection_uses_the_shared_deadline_without_restarting_a_three_second_limit() {
        let id = session_id();
        let _broker = crate::sessions::registry_key::start(&id).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut connection = BrokerConnection::open(&id, std::process::id(), deadline, false).unwrap();
        let mut request = [0; 37]; request[..4].copy_from_slice(b"RCK1");
        connection.exchange(&mut request, true).unwrap().fill(0);
        std::thread::sleep(Duration::from_millis(3050));
        connection.exchange(&mut request, true).unwrap().fill(0);
        std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
        assert!(connection.exchange(&mut request, true).is_err());
    }

    #[test]
    fn a_different_sid_is_rejected_even_when_the_pid_matches() {
        use windows_sys::Win32::Security::{CreateWellKnownSid, WinWorldSid, SECURITY_MAX_SID_SIZE};
        let current = token_user(unsafe { GetCurrentProcess() }).unwrap();
        verify_user(&current, &current).unwrap();
        let mut sid = vec![0usize; (SECURITY_MAX_SID_SIZE as usize).div_ceil(std::mem::size_of::<usize>())];
        let mut size = SECURITY_MAX_SID_SIZE;
        assert_ne!(unsafe { CreateWellKnownSid(WinWorldSid, null_mut(), sid.as_mut_ptr().cast(), &mut size) }, 0);
        let mut other = vec![0usize; std::mem::size_of::<TOKEN_USER>().div_ceil(std::mem::size_of::<usize>())];
        unsafe { (*other.as_mut_ptr().cast::<TOKEN_USER>()).User.Sid = sid.as_mut_ptr().cast(); }
        assert!(verify_user(&other, &current).is_err());
    }

    #[test]
    fn record_transfer_verifies_server_and_preserves_the_original_scope() {
        let bytes = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = bytes[..16].iter().map(|b| format!("{b:02x}")).collect();
        let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let _broker = crate::sessions::registry_key::start(&id).unwrap();
        let body = vec![42; crate::sessions::registry_key::MAX_RECORD_BYTES];
        let mut put = vec![0; 37];
        put[..4].copy_from_slice(b"RCP3");
        put.extend_from_slice(&(body.len() as u32).to_le_bytes());
        put.extend_from_slice(&body);
        assert!(exchange(&id, std::process::id().wrapping_add(1), &mut put, false).is_err());
        assert_eq!(exchange(&id, std::process::id(), &mut put, false).unwrap(), Vec::<u8>::new());
        let mut get = vec![0; 37];
        get[..4].copy_from_slice(b"RCG3");
        assert_eq!(exchange(&id, std::process::id(), &mut get, false).unwrap(), body);
        get[4] = 1;
        assert!(exchange(&id, std::process::id(), &mut get, false).is_err());
        get[4] = 0;
        assert_eq!(exchange(&id, std::process::id(), &mut get, false).unwrap(), body);
    }

    #[test]
    fn verifies_real_broker_and_rejects_a_forged_process_identity() {
        let bytes = crate::protocol::secure_server_nonce().unwrap();
        let hex: String = bytes[..16].iter().map(|b| format!("{b:02x}")).collect();
        let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let _broker = crate::sessions::registry_key::start(&id).unwrap();
        assert!(read(&id, std::process::id().wrapping_add(1)).is_err());
        let key = read(&id, std::process::id()).unwrap();
        assert_eq!(key.bytes, read(&id, std::process::id()).unwrap().bytes);
    }
}
