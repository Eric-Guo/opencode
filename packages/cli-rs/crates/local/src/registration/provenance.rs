//! The domain in which the service PID and loopback address have meaning (service-provenance.ts).

use std::io;

use serde::{Deserialize, Serialize};

use super::Registration;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provenance {
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    pub boot: String,
    pub pid_namespace: String,
    pub net_namespace: String,
    pub started: String,
}

/// The execution domain of this client, with the process start ticks of a service in that domain.
#[cfg(target_os = "linux")]
pub fn provenance(pid: u32) -> io::Result<Option<Provenance>> {
    use std::fs;
    let stat = crate::read_lossy(std::path::Path::new("/proc/self/stat"))?;
    if !stat.starts_with(&format!("{} ", std::process::id())) {
        return Err(io::Error::other(
            "Linux /proc uses a different PID namespace; cannot safely manage service processes",
        ));
    }
    let stat = if pid == std::process::id() { stat } else { read_stat(pid)? };
    Ok(Some(Provenance {
        platform: "linux".into(),
        host: Some(rustix::system::uname().nodename().to_string_lossy().into_owned()),
        boot: fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim().into(),
        pid_namespace: fs::read_link("/proc/self/ns/pid")?.to_string_lossy().into_owned(),
        net_namespace: fs::read_link("/proc/self/ns/net")?.to_string_lossy().into_owned(),
        started: process(&stat)?.1.to_owned(),
    }))
}

#[cfg(not(target_os = "linux"))]
pub fn provenance(_: u32) -> io::Result<Option<Provenance>> {
    Ok(None)
}

impl Registration {
    /// Check before contacting a registered loopback address, handing off terminals or signaling the owner.
    pub fn owner_alive(&self) -> io::Result<bool> {
        #[cfg(target_os = "linux")]
        {
            let Some(owner) = &self.provenance else {
                return Err(io::Error::other(
                    "Legacy service registration has no execution domain. Stop the old service in its original environment before restarting it.",
                ));
            };
            if !super::decimal(&owner.started) {
                return Err(io::Error::other("Invalid service process identity; cannot safely replace its owner"));
            }
            if !provenance(std::process::id())?.is_some_and(|current| {
                owner.platform == current.platform
                    && owner.host == current.host
                    && owner.boot == current.boot
                    && owner.pid_namespace == current.pid_namespace
                    && owner.net_namespace == current.net_namespace
            }) {
                return Err(io::Error::other(
                    "Service registration belongs to a different execution domain or namespace. Use its original environment, or a standalone server with a separate database.",
                ));
            }
            let stat = match read_stat(self.pid) {
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound
                        || error.raw_os_error() == Some(rustix::io::Errno::SRCH.raw_os_error()) =>
                {
                    return Ok(false);
                }
                result => result?,
            };
            let (state, started) = process(&stat)?;
            Ok(state != "Z" && started == owner.started)
        }
        #[cfg(not(target_os = "linux"))]
        if self.provenance.is_some() {
            return Err(io::Error::other("Service registration belongs to a different execution domain or namespace"));
        }
        #[cfg(all(unix, not(target_os = "linux")))]
        {
            use rustix::process::{Pid, test_kill_process};
            let Some(pid) = i32::try_from(self.pid).ok().and_then(Pid::from_raw) else { return Ok(false) };
            match test_kill_process(pid) {
                Ok(()) => Ok(true),
                Err(rustix::io::Errno::SRCH) => Ok(false),
                Err(error) => Err(error.into()),
            }
        }
        #[cfg(windows)]
        {
            use opencode_util::win;
            if !win::process_alive(self.pid) {
                return Ok(false);
            }
            // Native GetProcessTimes is cheap enough to check even on discovery. With a legacy registration
            // or an inaccessible process, the caller still has to verify the listener.
            Ok(self
                .windows_started
                .as_ref()
                .is_none_or(|expected| win::process_started(self.pid).ok().is_none_or(|started| started == *expected)))
        }
    }
}

#[cfg(target_os = "linux")]
fn read_stat(pid: u32) -> io::Result<String> {
    crate::read_lossy(std::path::Path::new(&format!("/proc/{pid}/stat")))
}

// Field 2 can contain spaces and closing parentheses. Fields 3 and 22 are state and start ticks.
#[cfg(any(target_os = "linux", test))]
fn process(stat: &str) -> io::Result<(&str, &str)> {
    let invalid = || io::Error::other("Cannot establish Linux process identity");
    let mut fields = stat.rsplit_once(')').ok_or_else(invalid)?.1.split_whitespace();
    let state = fields.next().ok_or_else(invalid)?;
    let started = fields.nth(18).filter(|value| super::decimal(value)).ok_or_else(invalid)?;
    Ok((state, started))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_start_ticks_after_embedded_parentheses_and_spaces() {
        let stat = "4 (sleep) more) Z 1 4 4 0 0 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 4096";
        assert_eq!(super::process(stat).unwrap(), ("Z", "12345"));
        assert!(super::process("4 (sleep) S 1").is_err());
    }
}
