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

fn exchange(connection: &mut BrokerConnection, index: u32, stage: u8, request: &mut [u8]) -> io::Result<bool> {
    let result = connection.exchange(request, stage == CREDENTIAL || stage == REPLAY_KEY);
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
    let result = (|| {
        let mut connection = match BrokerConnection::open(id, pid, deadline, false) {
            Ok(connection) => connection,
            Err(error) => return reply(0, REGISTERED, pid, Err(error)),
        };
        if exchange(&mut connection, 0, REGISTERED, &mut bytes)? {
            exchange(&mut connection, 0, CONNECTION, &mut request(b"RCI1", None))?;
        }
        Ok(())
    })();
    bytes.fill(0);
    result
}

pub(crate) fn attach(id: &str, pid: u32, replay: bool) -> io::Result<()> {
    let deadline = deadline(&mut io::stdin().lock())?;
    if pid == 0 { return Err(io::Error::other("invalid session key identity")); }
    let mut connection = match BrokerConnection::open(id, pid, deadline, false) {
        Ok(connection) => connection,
        Err(error) => return reply(0, CONNECTION, pid, Err(error)),
    };
    for (stage, magic) in [(CONNECTION, b"RCI1"), (CREDENTIAL, b"RCA1"), (REPLAY_KEY, b"RCK1")] {
        if stage == REPLAY_KEY && !replay { break; }
        if !exchange(&mut connection, 0, stage, &mut request(magic, None))? { break; }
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
        if exchange(&mut connection, index, CONNECTION, &mut request(b"RCI1", None))? {
            exchange(&mut connection, index, RECORD, &mut request(b"RCG3", Some(&scope)))?;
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
