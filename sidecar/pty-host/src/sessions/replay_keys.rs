use std::io::{self, Read, Write};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type KeyResult = io::Result<crate::sessions::registry_key::Key>;

#[cfg(windows)]
pub(crate) fn read() -> io::Result<()> {
    read_with_io(&mut io::stdin().lock(), &mut io::stdout().lock(),
        crate::sessions::registry_key_client::read_until)
}

fn read_with_io(input: &mut impl Read, output: &mut impl Write,
    read_key: impl Fn(&str, u32, Instant) -> KeyResult + Send + Sync + 'static) -> io::Result<()> {
    let mut header = [0u8; 12];
    input.read_exact(&mut header)?;
    let count = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    if count == 0 || count > 256 { return Err(io::ErrorKind::InvalidData.into()); }
    let cutoff = u64::from_le_bytes(header[4..].try_into().unwrap());
    let mut identities = Vec::with_capacity(count);
    for _ in 0..count {
        let mut identity = [0u8; 40];
        input.read_exact(&mut identity)?;
        let id = std::str::from_utf8(&identity[..36]).map_err(|_| io::ErrorKind::InvalidData)?;
        let pid = u32::from_le_bytes(identity[36..].try_into().unwrap());
        if !crate::sessions::registry_key::valid_session_id(id) || pid == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        identities.push((id.to_owned(), pid));
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(io::Error::other)?.as_millis() as u64;
    let deadline = Instant::now() + Duration::from_millis(cutoff.saturating_sub(now));
    let reader = Arc::new(read_key);
    let (sender, receiver) = mpsc::channel();
    for (index, (id, pid)) in identities.into_iter().enumerate() {
        if Instant::now() >= deadline { break; }
        let (reader, sender) = (reader.clone(), sender.clone());
        let _ = std::thread::Builder::new().spawn(move || {
            let result = reader(&id, pid, deadline);
            let _ = sender.send((index, result));
        });
    }
    drop(sender);
    let mut received = vec![false; count];
    while let Ok((index, result)) = receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        received[index] = true;
        write_reply(output, index, result)?;
    }
    for (index, done) in received.into_iter().enumerate() {
        if !done {
            write_reply(output, index, Err(io::Error::new(io::ErrorKind::TimedOut, "session key transfer timed out")))?;
        }
    }
    Ok(())
}

fn write_reply(output: &mut impl Write, index: usize, result: KeyResult) -> io::Result<()> {
    let error;
    let (status, bytes): (u8, &[u8]) = match &result {
        Ok(key) => (0, &key.bytes),
        Err(failure) => {
            error = failure.to_string();
            (1, &error.as_bytes()[..error.len().min(4095)])
        }
    };
    output.write_all(&(index as u32).to_le_bytes())?;
    output.write_all(&((bytes.len() + 1) as u32).to_le_bytes())?;
    output.write_all(&[status])?;
    output.write_all(bytes)?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(count: u32, budget: u64) -> Vec<u8> {
        let mut input = count.to_le_bytes().to_vec();
        let cutoff = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 + budget;
        input.extend_from_slice(&cutoff.to_le_bytes());
        for pid in 1..=count {
            input.extend_from_slice(b"01234567-89ab-cdef-0123-456789abcdef");
            input.extend_from_slice(&pid.to_le_bytes());
        }
        input
    }

    #[test]
    fn streams_healthy_key_before_unavailable_brokers_finish() {
        let (sender, receiver) = mpsc::channel();
        struct Output(mpsc::Sender<Vec<u8>>, Vec<u8>);
        impl Write for Output {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> { self.1.extend_from_slice(bytes); Ok(bytes.len()) }
            fn flush(&mut self) -> io::Result<()> { self.0.send(std::mem::take(&mut self.1)).unwrap(); Ok(()) }
        }
        let input = request(5, 1000);
        let worker = std::thread::spawn(move || {
            read_with_io(&mut input.as_slice(), &mut Output(sender, Vec::new()), |_, pid, _| {
                if pid < 5 { std::thread::sleep(Duration::from_secs(3)); }
                Ok(crate::sessions::registry_key::Key { bytes: [pid as u8; 32] })
            }).unwrap();
        });
        let first = receiver.recv_timeout(Duration::from_millis(800)).unwrap();
        assert_eq!(u32::from_le_bytes(first[..4].try_into().unwrap()), 4);
        assert_eq!(first[8], 0);
        assert_eq!(&first[9..], &[5; 32]);
        worker.join().unwrap();
        let failures: Vec<_> = receiver.try_iter().collect();
        assert_eq!(failures.len(), 4);
        assert!(failures.iter().all(|reply| reply[8] == 1));
    }

    #[test]
    fn rejects_invalid_or_oversized_requests_before_key_reads() {
        for count in [0, 257] {
            assert!(read_with_io(&mut request(count, 100).as_slice(), &mut Vec::new(), |_, _, _| panic!()).is_err());
        }
        let mut invalid = request(1, 100);
        invalid[12] = b'z';
        assert!(read_with_io(&mut invalid.as_slice(), &mut Vec::new(), |_, _, _| panic!()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn retrieves_distinct_keys_through_authenticated_windows_brokers() {
        let mut brokers = Vec::new();
        let mut identities = Vec::new();
        let mut expected = Vec::new();
        for _ in 0..2 {
            let nonce = crate::protocol::secure_server_nonce().unwrap();
            let hex: String = nonce[..16].iter().map(|byte| format!("{byte:02x}")).collect();
            let id = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
            brokers.push(crate::sessions::registry_key::start(&id).unwrap());
            expected.push(crate::sessions::registry_key_client::read_until(&id, std::process::id(), Instant::now() + Duration::from_secs(3)).unwrap());
            identities.push(id);
        }
        let mut input = request(2, 3000);
        for (index, id) in identities.iter().enumerate() {
            let offset = 12 + 40 * index;
            input[offset..offset + 36].copy_from_slice(id.as_bytes());
            input[offset + 36..offset + 40].copy_from_slice(&std::process::id().to_le_bytes());
        }
        let mut output = Vec::new();
        read_with_io(&mut input.as_slice(), &mut output, crate::sessions::registry_key_client::read_until).unwrap();
        assert_eq!(output.len(), 82);
        assert_ne!(expected[0].bytes, expected[1].bytes);
        for reply in output.chunks_exact(41) {
            let index = u32::from_le_bytes(reply[..4].try_into().unwrap()) as usize;
            assert_eq!(reply[8], 0);
            assert_eq!(&reply[9..], &expected[index].bytes);
        }
    }
}
