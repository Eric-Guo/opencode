use super::{lifetime, lock, presence};
use opencode_kit::client::local;
use std::io;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use ureq::http::HeaderValue;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    adapter: PathBuf,
    binary: String,
    registration: PathBuf,
    lease: PathBuf,
    stamps: [String; 3],
    pub(super) pid: u32,
    birth: String,
    pub(super) port: u16,
    pub(super) scope: String,
    pub(super) generation: String,
    pub(super) instance: String,
    proof: String,
}

static BINDING: OnceLock<Binding> = OnceLock::new();

pub(super) fn get() -> &'static Binding {
    BINDING.get().unwrap_or_else(|| lock())
}

pub(super) fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

pub(super) fn secret(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Binding {
    pub(super) fn authorization(&self) -> HeaderValue {
        let mut value = HeaderValue::from_str(&format!(
            "Lite {}.{}.{}",
            self.proof, self.scope, self.generation
        ))
        .unwrap_or_else(|_| lock());
        value.set_sensitive(true);
        value
    }

    pub(super) fn files(&self) -> io::Result<[PathBuf; 3]> {
        let root = self.registration.ancestors().nth(3).ok_or_else(denied)?;
        // Only the original zero-length marker's file identity crosses the
        // pipe. Never read enrollment contents or the account credential.
        let marker = std::fs::read_dir(root)?
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().starts_with("enrolled-"))
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        Ok([self.registration.clone(), self.lease.clone(), marker.path()])
    }
}

pub(super) fn install(binding: Binding) -> io::Result<()> {
    if binding.pid <= 1
        || binding.port == 0
        || !secret(&binding.proof)
        || !binding.adapter.is_absolute()
        || binding.birth.is_empty()
        || [&binding.scope, &binding.generation, &binding.instance]
            .iter()
            .any(|s| s.len() != 36 || !s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
    {
        return Err(denied());
    }
    BINDING.set(binding).map_err(|_| denied())?;
    let b = get();
    if !local::install(b.port, b.authorization(), verify, presence::epoch) {
        return Err(denied());
    }
    lifetime::observe(b.pid, b.files()?)?;
    current()
}

pub(super) fn current() -> io::Result<()> {
    let b = get();
    let files = match b.files() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => lock(),
        other => other?,
    };
    for (i, path) in files.iter().enumerate() {
        let meta = match path.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => lock(),
            other => other?,
        };
        if !meta.is_file()
            || (i == 2 && meta.len() != 0)
            || lifetime::stamp(path, &meta)?.to_string() != b.stamps[i]
        {
            lock()
        }
    }
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(&b.registration)?)?;
    if value["id"] != b.instance
        || value["pid"].as_u64() != Some(u64::from(b.pid))
        || value["url"] != format!("http://127.0.0.1:{}", b.port)
    {
        lock()
    }
    Ok(())
}

// Only short-lived, same-user platform observations. Keep bootstrap handles
// out of helpers and always reap a timed-out observation.
fn observe(command: &mut Command) -> io::Result<Output> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_millis(750);
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(4));
    }
    child.wait_with_output()
}

fn verify(tcp: &TcpStream) -> io::Result<()> {
    let result = peer(tcp);
    if result.is_err() {
        presence::uncertain()
    }
    result
}

fn peer(tcp: &TcpStream) -> io::Result<()> {
    let b = get();
    let local = tcp.local_addr()?;
    let remote = tcp.peer_addr()?;
    if !local.ip().is_loopback() {
        return Err(denied());
    }
    let pid = b.pid.to_string();
    // The reverse tuple appears only once the listening process accepts.
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        #[cfg(windows)]
        let ok = {
            let output = observe(Command::new(&b.adapter).args([
                "peer",
                &pid,
                &remote.port().to_string(),
                &local.port().to_string(),
            ]))?;
            output.status.success() && output.stdout.trim_ascii() == b"accepted"
        };
        #[cfg(not(windows))]
        let ok = {
            let output = observe(Command::new("/usr/sbin/lsof").args([
                "-nP",
                "-a",
                "-p",
                &pid,
                "-iTCP",
                "-sTCP:ESTABLISHED",
                "-Fn",
            ]))?;
            let expected = format!("n{remote}->{local}");
            output.status.success()
                && String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .any(|s| s == expected)
        };
        if ok {
            break;
        }
        if Instant::now() >= deadline {
            return Err(denied());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let output = observe(Command::new(&b.adapter).args(["identity", &pid]))?;
    if output.status.code() == Some(3) {
        lock()
    }
    if !output.status.success() {
        return Err(denied());
    }
    let identity = String::from_utf8_lossy(&output.stdout);
    let expected = format!("{} {}", b.birth, b.binary);
    if identity.trim().split_once(' ').map(|(_, v)| v) != Some(expected.as_str()) {
        lock()
    }
    current()
}
