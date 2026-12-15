//! Stops the registered service and waits for its process to exit.

use opencode_api::transport::Transport;
use opencode_local::registration::{self, Registration};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::handoff;
use crate::probe::REQUEST_TIMEOUT;

/// What happens to persistent terminals (`StopOptions.pty`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Pty {
    /// Drop any published handoff.
    #[default]
    Clear,
    /// Publish the terminals for the next service first.
    Handoff,
}

/// The SIGTERM grace period and the wait after SIGKILL: `attempts` polls `interval` apart.
#[derive(Clone, Copy, Debug)]
pub struct Poll {
    pub interval: Duration,
    pub attempts: u32,
}

impl Default for Poll {
    /// 50 ms apart for the service's whole shutdown deadline (`stopPollInterval`, `stopPollAttempts`): after
    /// SIGTERM it tears down for up to 10 s and flushes its logs for 1.5 s (`shutdownDeadline`,
    /// `shutdownLogFlush`), which SIGKILL must not cut short.
    fn default() -> Self {
        Self { interval: Duration::from_millis(50), attempts: (10_000 + 1_500) / 50 }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Ownership(#[from] std::io::Error),
    #[error("Server process {0} is still running")]
    StillRunning(u32),
    #[error(
        "Process {pid} is not the OpenCode server registered in {}, so it was not stopped. Remove that file if the server is gone.",
        file.display()
    )]
    NotTheServer { pid: u32, file: PathBuf },
}

/// Stops the registered service. Never signal a PID that has been reused by another process.
pub async fn stop(transport: Arc<dyn Transport>, file: &Path, pty: Pty, poll: Poll) -> Result<(), Error> {
    stop_info(transport, file, registration::read_checked(file)?, pty, poll).await
}

/// Stops `expected`, a service probed earlier, only while `file` still registers it. A service that replaced it
/// in the meantime may be newer and is left running.
pub async fn replace(
    transport: Arc<dyn Transport>,
    file: &Path,
    expected: &Registration,
    pty: Pty,
    poll: Poll,
) -> Result<(), Error> {
    match registration::read_checked(file)? {
        Some(current) if current.same(expected) => stop_info(transport, file, Some(current), pty, poll).await,
        _ => Ok(()),
    }
}

async fn stop_info(
    transport: Arc<dyn Transport>,
    file: &Path,
    info: Option<Registration>,
    pty: Pty,
    poll: Poll,
) -> Result<(), Error> {
    let Some(info) = info else {
        handoff::clear(file);
        return Ok(());
    };
    if !info.owner_alive()? {
        return Ok(());
    }
    #[cfg(windows)]
    let started = match &info.windows_started {
        Some(started) => started.clone(),
        None => {
            // Legacy Windows registrations have no start time. Pin it before verifying the listener.
            let started = opencode_util::win::process_started(info.pid)?;
            if !crate::probe::legacy_windows_owner(transport.as_ref(), &info).await? {
                return Ok(());
            }
            started
        }
    };
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        // Without a start time, require a matching listener or an unresponsive connected service.
        let probe = crate::probe::probe(transport.as_ref(), &info, REQUEST_TIMEOUT).await;
        if !probe.timed_out && !probe.service.is_some_and(|service| service.compatible) {
            return Err(Error::NotTheServer { pid: info.pid, file: file.to_owned() });
        }
    }
    if !registration::read_checked(file)?.is_some_and(|current| current.same(&info)) {
        return Ok(());
    }
    match pty {
        Pty::Handoff => handoff::prepare(transport, file, &info, REQUEST_TIMEOUT).await,
        Pty::Clear => handoff::clear(file),
    }
    // Handoff can outlive the service. Only the server holding its publication lease removes the file.
    if !registration::read_checked(file)?.is_some_and(|current| current.same(&info)) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let _ = poll;
        tokio::task::spawn_blocking(move || opencode_util::win::terminate_if_started(info.pid, &started))
            .await
            .map_err(std::io::Error::other)??;
        Ok(())
    }
    #[cfg(unix)]
    terminate(&info, poll).await
}

/// The file may disappear or change owners during shutdown. Wait and escalate on the original process only.
#[cfg(unix)]
async fn terminate(info: &Registration, poll: Poll) -> Result<(), Error> {
    use rustix::process::{Pid, Signal};
    let Some(pid) = i32::try_from(info.pid).ok().and_then(Pid::from_raw) else { return Ok(()) };
    // Pin the PID before rechecking its start ticks so reuse cannot redirect either signal.
    #[cfg(target_os = "linux")]
    let handle = match rustix::process::pidfd_open(pid, rustix::process::PidfdFlags::empty()) {
        Err(rustix::io::Errno::SRCH) => return Ok(()),
        result => result.map_err(std::io::Error::from)?,
    };
    for signal in [Signal::TERM, Signal::KILL] {
        if !info.owner_alive()? {
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        let sent = rustix::process::pidfd_send_signal(&handle, signal);
        #[cfg(not(target_os = "linux"))]
        let sent = rustix::process::kill_process(pid, signal);
        if let Err(error) = sent {
            if error == rustix::io::Errno::SRCH {
                return Ok(());
            }
            return Err(std::io::Error::from(error).into());
        }
        for attempt in 0..=poll.attempts {
            if !info.owner_alive()? {
                return Ok(());
            }
            if attempt < poll.attempts {
                tokio::time::sleep(poll.interval).await;
            }
        }
    }
    Err(Error::StillRunning(info.pid))
}

/// The standalone server is a child we started, independent of the service registration.
#[cfg(unix)]
pub(crate) fn signal(pid: u32) {
    use rustix::process::{Pid, Signal, kill_process};
    let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else { return };
    let _ = kill_process(pid, Signal::TERM);
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;

    #[tokio::test]
    async fn replace_leaves_a_service_that_took_over_the_registration() {
        let mut newer = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let file = std::env::temp_dir().join(format!("opencode-stop-replace-{}.json", std::process::id()));
        let registration = |pid, version: &str| Registration {
            id: None,
            version: Some(version.into()),
            url: "http://127.0.0.1:1".into(),
            pid,
            password: None,
            provenance: None,
            windows_started: None,
        };
        std::fs::write(&file, serde_json::to_string(&registration(newer.id(), "2.0.0")).unwrap()).unwrap();
        let transport: Arc<dyn Transport> = Arc::new(opencode_api::transport::Reqwest::default());
        replace(transport, &file, &registration(1, "1.0.0"), Pty::Clear, Poll::default()).await.unwrap();
        assert!(newer.try_wait().unwrap().is_none() && file.exists());
        newer.kill().unwrap();
        newer.wait().unwrap();
        std::fs::remove_file(file).unwrap();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stops_only_the_registered_windows_owner() {
        // `ping` waits a second between echoes; `timeout` needs a console on stdin.
        let mut child = std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let dir = opencode_util::temp::tempdir().unwrap();
        let file = dir.path().join("service.json");
        let mut info = crate::testing::registered(4096, "p");
        info.pid = child.id();
        info.windows_started = Some("0".into());
        let server = Arc::new(crate::testing::Server::default());
        std::fs::write(&file, serde_json::to_vec(&info).unwrap()).unwrap();
        stop(server.clone(), &file, Pty::Clear, Poll::default()).await.unwrap();
        assert!(child.try_wait().unwrap().is_none());
        info.windows_started = Some(opencode_util::win::process_started(child.id()).unwrap());
        std::fs::write(&file, serde_json::to_vec(&info).unwrap()).unwrap();
        stop(server.clone(), &file, Pty::Clear, Poll::default()).await.unwrap();
        assert!(server.requests().is_empty());
        child.wait().unwrap();
        assert!(file.exists());
    }
}
