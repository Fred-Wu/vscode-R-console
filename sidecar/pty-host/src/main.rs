mod protocol;
mod runtime;
mod sessions;

use runtime::host;
use sessions::registry_lock;
#[cfg(windows)]
use sessions::{registry_key_client, windows_pipe_security};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--lock-session-registry") {
        let result = if args.len() == 2 {
            registry_lock::hold(std::path::Path::new(&args[1]))
        } else { Err(std::io::Error::other("--lock-session-registry requires a lock path")) };
        if let Err(error) = result {
            eprintln!("R_CONSOLE_HOST error: {error}");
            // Fixed status for positively identified lock contention. Other
            // failures must not authorize automatic retries in the extension.
            std::process::exit(if error.kind() == std::io::ErrorKind::WouldBlock { 75 } else { 1 });
        }
        return;
    }
    #[cfg(windows)]
    if args.first().map(String::as_str) == Some("--save-session-registry") {
        let result = if args.len() == 2 {
            registry_lock::save(std::path::Path::new(&args[1]))
        } else { Err(std::io::Error::other("--save-session-registry requires a lock path")) };
        if let Err(error) = result {
            eprintln!("R_CONSOLE_HOST error: {error}");
            std::process::exit(if error.kind() == std::io::ErrorKind::WouldBlock { 75 } else { 1 });
        }
        return;
    }
    #[cfg(windows)]
    if let Err(error) = windows_launch_or_run_real_host() {
        eprintln!("R_CONSOLE_HOST error: {error}");
        std::process::exit(1);
    }

    #[cfg(windows)]
    return;

    #[cfg(not(windows))]
    run_host(std::env::args().skip(1).collect());
}

fn run_host(args: Vec<String>) {
    if let Err(error) = host::run(args) {
        eprintln!("R_CONSOLE_HOST error: {error}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
fn windows_launch_or_run_real_host() -> Result<(), Box<dyn std::error::Error>> {
    const REAL_HOST_ENV: &str = "VSC_R_CONSOLE_REAL_HOST";

    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--session-connection") {
        if args.len() != 3 { return Err("--session-connection requires UUID and expected PID".into()); }
        registry_key_client::connection(&args[1], args[2].parse()?)?;
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--session-record") {
        if args.len() != 3 { return Err("--session-record requires a session UUID and PID".into()); }
        registry_key_client::record(&args[1], args[2].parse()?)?;
        return Ok(());
    }
    if matches!(args.first().map(String::as_str), Some("--read-session-key" | "--read-session-credential")) {
        use std::io::Write;
        if args.len() != 3 { return Err("--read-session-key requires a session UUID and PID".into()); }
        let key = if args[0] == "--read-session-key" { registry_key_client::read(&args[1], args[2].parse()?)? }
            else { registry_key_client::read_secret(&args[1], args[2].parse()?, b"RCA1")? };
        std::io::stdout().lock().write_all(&key.bytes)?;
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("--secure-session-pipe") {
        if args.len() != 2 {
            return Err("--secure-session-pipe requires one pipe name".into());
        }
        windows_pipe_security::secure_session_pipe(&args[1])?;
        return Ok(());
    }
    if std::env::var_os(REAL_HOST_ENV).is_some() {
        unsafe {
            // The real sidecar owns the embedded R session and TCP server. It
            // must not remain attached to VS Code's console-control group.
            let _ = windows_sys::Win32::System::Console::FreeConsole();
        }
        run_host(args);
        return Ok(());
    }

    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, DETACHED_PROCESS,
    };

    let exe = std::env::current_exe()?;
    let base_flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
    let breakaway_flags = base_flags | CREATE_BREAKAWAY_FROM_JOB;

    let _child = spawn_windows_real_host(&exe, &args, REAL_HOST_ENV, breakaway_flags)
        .or_else(|_| spawn_windows_real_host(&exe, &args, REAL_HOST_ENV, base_flags))?;
    Ok(())
}

#[cfg(windows)]
fn spawn_windows_real_host(
    exe: &std::path::Path,
    args: &[String],
    real_host_env: &str,
    creation_flags: u32,
) -> std::io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let mut command = Command::new(exe);
    command
        .args(args)
        .env(real_host_env, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .creation_flags(creation_flags);
    command.spawn()
}
