use std::io::{self, Read, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use super::registry_key::MAX_RECORD_BYTES;
use super::registry_key_client::BrokerConnection;

const REGISTERED: u8 = 0;
const CONNECTION: u8 = 1;
const CREDENTIAL: u8 = 2;
const REPLAY_KEY: u8 = 3;
const RECORD: u8 = 4;

fn reply(index: u32, stage: u8, pid: u32, result: io::Result<Vec<u8>>) -> io::Result<()> {
    let (status, mut bytes) = match result {
        Ok(bytes) => (0, bytes),
        Err(error) => (1, error.to_string().into_bytes().into_iter().take(4096).collect()),
    };
    let mut header = [0; 16];
    header[..4].copy_from_slice(&index.to_le_bytes());
    header[4..8].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    header[8..12].copy_from_slice(&pid.to_le_bytes());
    header[12] = stage;
    header[13] = status;
    let mut output = io::stdout().lock();
    let result = output.write_all(&header).and_then(|()| output.write_all(&bytes)).and_then(|()| output.flush());
    bytes.fill(0);
    result
}

fn request(magic: &[u8; 4], scope: Option<&[u8; 32]>) -> Vec<u8> {
    let mut bytes = vec![0; 37];
    bytes[..4].copy_from_slice(magic);
    if let Some(scope) = scope { bytes[4..36].copy_from_slice(scope); }
    bytes
}

fn discovery_reply(connection: &mut BrokerConnection, index: u32, stage: u8, request: &mut [u8]) -> io::Result<bool> {
    let result = connection.exchange(request, false);
    let succeeded = result.is_ok();
    reply(index, stage, connection.pid, result)?;
    Ok(succeeded)
}

fn deadline(input: &mut impl Read) -> io::Result<Instant> {
    let mut bytes = [0; 8];
    input.read_exact(&mut bytes)?;
    let cutoff = u64::from_le_bytes(bytes);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(io::Error::other)?.as_millis() as u64;
    Ok(Instant::now() + Duration::from_millis(cutoff.saturating_sub(now).min(15_000)))
}

pub(crate) fn register(id: &str, pid: u32) -> io::Result<()> {
    let mut input = io::stdin().lock();
    let deadline = deadline(&mut input)?;
    let mut bytes = vec![0; 41];
    input.read_exact(&mut bytes)?;
    let size = u32::from_le_bytes(bytes[37..41].try_into().unwrap()) as usize;
    if pid == 0 || &bytes[..4] != b"RCP3" || bytes[36] != 0 || size == 0 || size > MAX_RECORD_BYTES {
        return Err(io::Error::other("invalid session record request"));
    }
    bytes.resize(41 + size, 0);
    if let Err(error) = input.read_exact(&mut bytes[41..]) { bytes.fill(0); return Err(error); }
    // Keep retryable registration and lookup failures inside the original child.
    // Once acknowledged, never write the registration a second time.
    let result = (|| {
        let mut stage = REGISTERED;
        for attempt in 1..=3 {
            let result = BrokerConnection::open(id, pid, deadline, false).and_then(|mut connection| {
                if stage == REGISTERED {
                    let ack = connection.exchange(&mut bytes, false)?;
                    if !ack.is_empty() { return Err(io::Error::other("invalid session broker response")); }
                    reply(0, REGISTERED, pid, Ok(ack))?;
                    stage = CONNECTION;
                }
                connection.exchange(&mut request(b"RCI1", None), false)
            });
            if attempt == 3 || Instant::now() + Duration::from_millis(100) >= deadline
                || !matches!(&result, Err(error) if matches!(error.raw_os_error(), Some(2 | 109 | 231 | 232 | 233 | 258 | 1460))) {
                return reply(0, stage, pid, result);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        unreachable!()
    })();
    bytes.fill(0);
    result
}

const SECURE: u8 = 5;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Mode { Attach, Shutdown, Security }

// Extension-to-helper framing only. The low 16 bits identify the selected
// member. The high 16 bits distinguish fields and attempts, including retries.
struct Request {
    index: u32,
    pid: u32,
    stage: u8,
    worker: usize,
    id: String,
    deadline: Instant,
}

impl Request {
    fn parse(frame: &[u8; 56], mode: Mode) -> io::Result<Self> {
        let mut cutoff = &frame[..8];
        let mut deadline = deadline(&mut cutoff)?;
        let index = u32::from_le_bytes(frame[8..12].try_into().unwrap());
        let pid = u32::from_le_bytes(frame[12..16].try_into().unwrap());
        let stage = frame[16];
        let worker = frame[17] as usize;
        let bad = || io::Error::new(io::ErrorKind::InvalidInput, "invalid helper request");
        if frame[18..20] != [0, 0] || index >> 16 == 0 { return Err(bad()); }
        let id = std::str::from_utf8(&frame[20..]).map_err(|_| bad())?;
        if mode == Mode::Security {
            if stage != SECURE || pid != 0 || worker != 0 || index as u16 >= 256 ||
                !frame[20..32].iter().all(u8::is_ascii_hexdigit) || frame[32..].iter().any(|&x| x != 0) {
                return Err(bad());
            }
            deadline = deadline.min(Instant::now() + Duration::from_millis(3500));
        } else if worker >= 4 || pid == 0 || !super::registry_key::valid_session_id(id)
            || !(matches!(stage, CONNECTION | CREDENTIAL) || (mode == Mode::Attach && stage == REPLAY_KEY)) {
            return Err(bad());
        }
        Ok(Self { index, pid, stage, worker, id: id.to_owned(), deadline })
    }

    fn broker(&self, cached: &mut Option<BrokerConnection>) -> io::Result<Vec<u8>> {
        let magic = match self.stage {
            CONNECTION => b"RCI1",
            CREDENTIAL => b"RCA1",
            _ => b"RCK1",
        };
        let mut pipe = match cached.take() {
            Some(pipe) if pipe.matches(&self.id, self.pid) => pipe,
            _ => BrokerConnection::open(&self.id, self.pid, self.deadline, false)?,
        };
        let result = pipe.exchange(&mut request(magic, None), self.stage != CONNECTION)?;
        if self.stage != REPLAY_KEY { *cached = Some(pipe); }
        Ok(result)
    }

    fn secure(&self) -> io::Result<Vec<u8>> {
        if Instant::now() >= self.deadline { return Err(io::ErrorKind::TimedOut.into()); }
        let name = format!(r"\\.\pipe\vscode-r-console-{}", &self.id[..12]);
        super::windows_pipe_security::secure_session_pipe(&name)?;
        if Instant::now() >= self.deadline { return Err(io::ErrorKind::TimedOut.into()); }
        Ok(Vec::new())
    }
}

pub(crate) fn serve(mode: Mode) -> io::Result<()> {
    use std::sync::mpsc::{self, RecvTimeoutError};
    let mut input = io::stdin().lock();
    let mut workers = Vec::new();
    let mut submitted = [false; 256];
    if mode != Mode::Security {
        for _ in 0..4 {
            let (tx, rx) = mpsc::sync_channel::<Request>(4);
            workers.push(tx);
            std::thread::Builder::new().spawn(move || {
                let mut cached = None;
                loop {
                    // Reuse a verified pipe for consecutive fields only. Do not
                    // keep a broker busy during a socket retry or another group.
                    let item = if cached.is_some() {
                        match rx.recv_timeout(Duration::from_millis(50)) {
                            Ok(item) => item,
                            Err(RecvTimeoutError::Timeout) => { cached = None; continue; }
                            Err(_) => break,
                        }
                    } else if let Ok(item) = rx.recv() { item } else { break; };
                    if reply(item.index, item.stage, item.pid, item.broker(&mut cached)).is_err() { break; }
                }
            })?;
        }
    }
    // The parent ends stdin after all replies or cancellation. In particular
    // an expired synchronous security call must never hold up process exit.
    let mut frame = [0; 56];
    while input.read(&mut frame[..1])? != 0 {
        input.read_exact(&mut frame[1..])?;
        let item = Request::parse(&frame, mode)?;
        if mode == Mode::Security {
            let index = item.index;
            if std::mem::replace(&mut submitted[index as u16 as usize], true) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            if let Err(error) = std::thread::Builder::new().spawn(move || {
                let _ = reply(index, SECURE, 0, item.secure());
            }) {
                reply(index, SECURE, 0, Err(error))?;
            }
        } else {
            workers[item.worker].try_send(item).map_err(|_| io::Error::other("broker worker unavailable"))?;
        }
    }
    Ok(())
}

pub(crate) fn discover() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut scope = [0; 32];
    input.read_exact(&mut scope)?;
    let mut count = [0; 4];
    input.read_exact(&mut count)?;
    let count = u32::from_le_bytes(count) as usize;
    if count == 0 || count > 65_536 { return Err(io::ErrorKind::InvalidInput.into()); }
    let mut ids = Vec::with_capacity(count);
    for _ in 0..count {
        let mut bytes = [0; 36];
        input.read_exact(&mut bytes)?;
        let id = std::str::from_utf8(&bytes).map_err(|_| io::ErrorKind::InvalidInput)?;
        if !super::registry_key::valid_session_id(id) { return Err(io::ErrorKind::InvalidInput.into()); }
        ids.push(id.to_owned());
    }
    discovery_groups(&ids, Duration::from_secs(10), |index, id, deadline| {
        let index = index as u32;
        let mut connection = match BrokerConnection::open(id, 0, deadline, true) {
            Ok(connection) => connection,
            Err(error) => return reply(index, CONNECTION, 0, Err(error)),
        };
        if discovery_reply(&mut connection, index, CONNECTION, &mut request(b"RCI1", None))? {
            discovery_reply(&mut connection, index, RECORD, &mut request(b"RCG3", Some(&scope)))?;
        }
        Ok(())
    })
}

fn discovery_groups(ids: &[String], budget: Duration,
    operation: impl Fn(usize, &str, Instant) -> io::Result<()> + Sync) -> io::Result<()> {
    for (group, ids) in ids.chunks(4).enumerate() {
        let deadline = Instant::now() + budget;
        let operation = &operation;
        std::thread::scope(|threads| -> io::Result<()> {
            let workers: Vec<_> = ids.iter().enumerate().map(|(offset, id)|
                threads.spawn(move || operation(group * 4 + offset, id, deadline))).collect();
            for worker in workers { worker.join().map_err(|_| io::Error::other("discovery worker failed"))??; }
            Ok(())
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, atomic::{AtomicUsize, Ordering}};

    #[test]
    fn stream_separates_security_from_credentials_and_forbids_replay_on_shutdown() {
        let mut frame = [0; 56];
        frame[10] = 1;
        frame[12] = 1;
        frame[16] = CREDENTIAL;
        frame[20..].copy_from_slice(b"00000000-0000-0000-0000-000000000001");
        assert!(Request::parse(&frame, Mode::Attach).is_ok());
        assert!(Request::parse(&frame, Mode::Shutdown).is_ok());
        assert!(Request::parse(&frame, Mode::Security).is_err());
        frame[16] = REPLAY_KEY;
        assert!(Request::parse(&frame, Mode::Attach).is_ok());
        assert!(Request::parse(&frame, Mode::Shutdown).is_err());
        frame[17] = 4;
        assert!(Request::parse(&frame, Mode::Attach).is_err());
        frame[17] = 0;
        frame[12] = 0;
        assert!(Request::parse(&frame, Mode::Attach).is_err());
        frame[16] = SECURE;
        frame[20..32].copy_from_slice(b"012345abcde0");
        frame[32..].fill(0);
        assert!(Request::parse(&frame, Mode::Security).is_ok());
        assert!(Request::parse(&frame, Mode::Attach).is_err());
        frame[20] = b'/';
        assert!(Request::parse(&frame, Mode::Security).is_err());
    }

    #[test]
    fn discovery_uses_four_workers_and_one_deadline_per_group_and_finishes_early() {
        let ids: Vec<_> = (0..10).map(|index| index.to_string()).collect();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let completed = AtomicUsize::new(0);
        let deadlines = Mutex::new(Vec::new());
        let started = Instant::now();
        discovery_groups(&ids, Duration::from_secs(10), |index, _, deadline| {
            assert!(completed.load(Ordering::SeqCst) >= index / 4 * 4);
            peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            deadlines.lock().unwrap().push((index, deadline));
            std::thread::sleep(Duration::from_millis(20));
            active.fetch_sub(1, Ordering::SeqCst);
            completed.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }).unwrap();
        assert_eq!(completed.load(Ordering::SeqCst), 10);
        assert!(peak.load(Ordering::SeqCst) <= 4);
        assert!(peak.load(Ordering::SeqCst) > 1);
        assert!(started.elapsed() < Duration::from_secs(2));
        let mut deadlines = deadlines.into_inner().unwrap(); deadlines.sort_by_key(|entry| entry.0);
        for group in deadlines.chunks(4) { assert!(group.iter().all(|entry| entry.1 == group[0].1)); }
        assert!(deadlines[4].1 > deadlines[0].1);
        assert!(deadlines[8].1 > deadlines[4].1);
    }
}
