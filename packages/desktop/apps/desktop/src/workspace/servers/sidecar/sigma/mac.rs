//! Mac-only process and Mach-O checks. No PATH lookup, process arguments or environment dumps.
use super::*;
use std::os::unix::fs::MetadataExt;
use std::process::{Command, Stdio};

pub(super) fn binary(path: &Path, expected: &str) -> Check<()> {
    use std::io::Read;
    regular(path)?;
    let mut header = [0; 8];
    let mut file = File::open(path).map_err(|_| PAIR)?;
    file.read_exact(&mut header).map_err(|_| PAIR)?;
    // Thin 64-bit, little-endian arm64.
    if header != [0xcf, 0xfa, 0xed, 0xfe, 12, 0, 0, 1] {
        return Err(PAIR);
    }
    let out = Command::new("/usr/bin/openssl")
        .args(["dgst", "-sha256"])
        .arg(path)
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| PAIR)?;
    if !out.status.success()
        || String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .last()
            != Some(expected)
    {
        return Err(PAIR);
    }
    Ok(())
}

#[allow(unsafe_code)]
pub(super) fn born(pid: u32) -> Option<u64> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    // SAFETY: the kernel fills a zero-initialized C proc_bsdinfo of the exact ABI size.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    // SAFETY: info is writable for size bytes and remains live until this call returns.
    let got = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            (&raw mut info).cast(),
            size,
        )
    };
    // SAFETY: geteuid has no arguments or memory preconditions.
    if got != size || info.pbi_pid != pid || info.pbi_uid != unsafe { libc::geteuid() } {
        return None;
    }
    Some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

fn lsof(args: &[&str]) -> Check<String> {
    let result = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-a"])
        .args(args)
        .env_clear()
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .output()
        .map_err(|_| OWNER)?;
    if !result.status.success() && (result.status.code() != Some(1) || !result.stderr.is_empty()) {
        return Err(OWNER);
    }
    String::from_utf8(result.stdout).map_err(|_| OWNER)
}

pub(super) fn vacant(db: &Path, port: u16) -> Check<()> {
    if db.exists() && !lsof(&["-t", db.to_str().ok_or(ROOT)?])?.is_empty() {
        return Err(OWNER);
    }
    if std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_err() {
        return Err(PORT);
    }
    Ok(())
}

pub(super) fn inspect(info: &probe::Info, db: &Path, port: u16) -> Check<(u64, PathBuf)> {
    let start = born(info.pid).ok_or(OWNER)?;
    let pid = info.pid.to_string();
    let output = Command::new("/bin/ps")
        .args(["-p", &pid, "-o", "comm="])
        .env_clear()
        .env("LC_ALL", "en_US.UTF-8")
        .output()
        .map_err(|_| OWNER)?;
    let path = PathBuf::from(
        std::str::from_utf8(&output.stdout)
            .map_err(|_| OWNER)?
            .trim(),
    );
    regular(&path)?;
    if path.file_name().and_then(|v| v.to_str()) != Some("opencode-cli") {
        return Err(OWNER);
    }
    let socket = lsof(&["-p", &pid, &format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fn"])?;
    if !socket
        .lines()
        .filter(|s| s.starts_with('n'))
        .eq([format!("n127.0.0.1:{port}")])
    {
        return Err(OWNER);
    }
    regular(db)?;
    let names = lsof(&["-t", db.to_str().ok_or(ROOT)?])?;
    if names.trim() != pid || born(info.pid) != Some(start) {
        return Err(OWNER);
    }
    // Match the executing text vnode as well as the reported path.
    let text = lsof(&["-p", &pid, "-d", "txt", "-Fi", path.to_str().ok_or(ROOT)?])?;
    let inode = format!("i{}", fs::metadata(&path).map_err(|_| OWNER)?.ino());
    if !text.lines().any(|s| s == inode) {
        return Err(OWNER);
    }
    Ok((start, path))
}
