//! Managed election only. Callers hold the per-profile lock across inspection and publication.
use super::*;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

static EXIT: OnceLock<std::sync::Mutex<std::sync::mpsc::Receiver<u8>>> = OnceLock::new();

fn journal(root: &Path) -> PathBuf {
    root.join("launching.json")
}

impl Stamp {
    pub(super) fn new(g: &Grant, pid: u32, created: u64, registration: String) -> Self {
        Self {
            pid,
            created,
            registration,
            subject: g.subject.clone(),
            generation: g.generation.clone(),
            origin: g.origin.clone(),
            scope: g.scope.clone(),
            image: stage::NODE.to_owned(),
        }
    }
    fn matches(&self, g: &Grant) -> bool {
        self.pid > 1
            && self.pid <= i32::MAX as u32
            && self.created != 0
            && *self == Self::new(g, self.pid, self.created, self.registration.clone())
    }
}

fn load(path: &Path) -> Check<Option<Stamp>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Ok(_) => {
            regular(path).map_err(|_| OWNER)?;
            serde_json::from_slice(&fs::read(path).map_err(|_| OWNER)?)
                .map(Some)
                .map_err(|_| OWNER)
        }
        Err(_) => Err(OWNER),
    }
}

fn write(root: &Path, dest: &Path, stamp: &Stamp) -> Check<()> {
    let tmp = root.join(format!(".publish-{}-{}", std::process::id(), stamp.created));
    let mut f = OpenOptions::new()
        .create_new(true)
        .mode(0o600)
        .write(true)
        .open(&tmp)
        .map_err(|_| OWNER)?;
    let result = (|| {
        serde_json::to_writer(&mut f, stamp).map_err(|_| OWNER)?;
        f.sync_all().map_err(|_| OWNER)?;
        // Exclusive publication. A raced-in election is never overwritten.
        fs::hard_link(&tmp, dest).map_err(|_| OWNER)?;
        File::open(root)
            .and_then(|d| d.sync_all())
            .map_err(|_| OWNER)
    })();
    let _cleanup = fs::remove_file(tmp);
    result
}

fn remove(path: &Path, stamp: &Stamp) -> Check<()> {
    if load(path)?.as_ref() != Some(stamp) {
        return Err(OWNER);
    }
    fs::remove_file(path).map_err(|_| OWNER)
}

/// A pipe gates exec. A crash or failed journal write closes the pipe, so no unrecorded
/// service can start. The fixed shell fragment never interpolates arguments. Both execs
/// retain the child's PID and kernel birth time on macOS.
pub(super) fn start(g: &Grant, root: &Path, env: &stage::Env, port: u16) -> Check<Stamp> {
    let binary = stage::path(root).join("opencode-native");
    let auth = (!identity::fixture()).then_some(("SIGMA_RUNE_AUTH", "serve"));
    let mut child = Command::new("/bin/sh")
        .args([
            "-c",
            r#"IFS= read -r gate && [ "$gate" = go ] || exit 1
            if [ "$SIGMA_RUNE_AUTH" = serve ]; then export SIGMA_RUNE_CHANNEL=3:$$; exec 3<&0 </dev/null; fi
            exec "$@""#,
            "sigma-gate",
        ])
        .arg(&binary)
        .args([
            "serve",
            "--service",
            "--hostname",
            "127.0.0.1",
            "--port",
            &port.to_string(),
        ])
        .env_clear()
        .envs(env)
        .envs(auth)
        .current_dir(root.join("home"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|_| PAIR)?;
    let mut pipe = child.stdin.take().ok_or(OWNER)?;
    let pid = child.id();
    let created = mac::born(pid);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    EXIT.set(std::sync::Mutex::new(rx)).map_err(|_| OWNER)?;
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
        let _reported = tx.send(code as u8);
    });
    let launch = Stamp::new(g, pid, created.ok_or(OWNER)?, String::new());
    let path = journal(root);
    write(root, &path, &launch)?;
    proxy::pending(root, &launch)?;
    if !g.current()
        || load(&path)?.as_ref() != Some(&launch)
        || mac::born(pid) != created
        || load(&lease(root))?.is_some()
        || root
            .join("state/opencode")
            .join(FILE)
            .try_exists()
            .map_err(|_| OWNER)?
    {
        return Err(OWNER);
    }
    mac::vacant(&root.join("data/opencode").join(DB), port)?;
    pipe.write_all(b"go\n").map_err(|_| OWNER)?;
    identity::transfer(&mut pipe)?;
    trace(root, "spawned-native");
    Ok(launch)
}

pub(super) fn wait(g: &Grant, file: &Path, db: &Path, launch: &Stamp) -> Check<()> {
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        if !g.current() {
            return Err(BIND);
        }
        if mac::born(launch.pid) != Some(launch.created) {
            let code = EXIT
                .get()
                .and_then(|rx| {
                    rx.lock()
                        .ok()?
                        .recv_timeout(Duration::from_millis(500))
                        .ok()
                })
                .ok_or(OWNER)?;
            return identity::failure(code);
        }
        if file.is_file() && db.is_file() {
            let (info, _) = read(file)?;
            if info.pid != launch.pid || info.url != g.origin {
                return Err(OWNER);
            }
            if let Ok((birth, node)) = mac::inspect(&info, db, port(&g.origin)?) {
                if birth != launch.created
                    || node != stage::path(&g.scope.join("e")).join("opencode-cli")
                {
                    return Err(OWNER);
                }
                mac::binary(&node, stage::NODE)?;
                if g.current() && mac::born(info.pid) == Some(birth) && authenticated(&info).is_ok()
                {
                    return Ok(());
                }
            }
        }
        if Instant::now() >= until {
            return Err(TIME);
        }
        thread::sleep(WAIT);
    }
}

/// A live journal allows another *attempt at verification*, never stop authority.
pub(super) fn resume(g: &Grant, root: &Path, file: &Path, db: &Path) -> Check<Option<Stamp>> {
    let path = journal(root);
    let launch = load(&path)?;
    let elected = load(&lease(root))?;
    let Some(prior) = elected.as_ref().or(launch.as_ref()) else {
        return Ok(None);
    };
    if !g.current()
        || !prior.matches(g)
        || launch.as_ref().is_some_and(|l| {
            !l.matches(g)
                || !l.registration.is_empty()
                || l.pid != prior.pid
                || l.created != prior.created
        })
        || elected.as_ref().is_some_and(|s| s.registration.len() != 64)
    {
        return Err(OWNER);
    }
    if process::is_alive(prior.pid) {
        if mac::born(prior.pid) != Some(prior.created) {
            return Err(OWNER);
        }
        if launch.is_some() {
            trace(root, "resume-launch");
        }
        return Ok(launch);
    }
    // A dead, scoped owner is recoverable only with a free DB and origin. A journal alone
    // cannot vouch for a stale service registration it never authenticated.
    let vacant = || -> Check<()> {
        mac::vacant(db, port(&g.origin)?)?;
        if !g.current()
            || process::is_alive(prior.pid)
            || load(&lease(root))? != elected
            || load(&path)? != launch
        {
            return Err(OWNER);
        }
        Ok(())
    };
    vacant()?;
    if file.try_exists().map_err(|_| OWNER)? {
        let (info, hash) = read(file)?;
        if info.url != g.origin
            || info.pid != prior.pid
            || elected.is_some() && hash != prior.registration
        {
            return Err(OWNER);
        }
        if elected.is_none() {
            // Process death between registration and lease publication leaves
            // no verified hash. Preserve the original privately before freeing
            // the registration slot, including across another interrupted boot.
            let saved = root.join(format!(".interrupted-{}-{}", prior.pid, prior.created));
            if !saved.try_exists().map_err(|_| OWNER)? {
                fs::hard_link(file, &saved).map_err(|_| OWNER)?;
                File::open(root)
                    .and_then(|d| d.sync_all())
                    .map_err(|_| OWNER)?;
            }
            if read(&saved)?.1 != hash {
                return Err(OWNER);
            }
        }
        vacant()?;
        if read(file)?.1 != hash {
            return Err(OWNER);
        }
        fs::remove_file(file).map_err(|_| OWNER)?;
    }
    vacant()?;
    if let Some(l) = &launch {
        remove(&path, l)?;
    }
    if let Some(e) = &elected {
        if !g.current() || process::is_alive(e.pid) {
            return Err(OWNER);
        }
        remove(&lease(root), e)?;
    }
    trace(root, "retired-dead-owner");
    Ok(None)
}

pub(super) fn publish(
    g: &Grant,
    root: &Path,
    file: &Path,
    launch: &Stamp,
    stamp: &Stamp,
) -> Check<()> {
    let path = journal(root);
    if !launch.matches(g)
        || launch.pid != stamp.pid
        || launch.created != stamp.created
        || !stamp.matches(g)
        || load(&path)?.as_ref() != Some(launch)
        || !g.current()
        || !same(file, stamp)
    {
        return Err(OWNER);
    }
    if !owns(root, stamp) {
        write(root, &lease(root), stamp)?;
    }
    if !owns(root, stamp) || !g.current() || !same(file, stamp) {
        return Err(OWNER);
    }
    remove(&path, launch)
}
