//! The account scope and endpoint are pinned by the issuer. Never take a profile path
//! from the renderer. A window can replace only its own agent's snapshot.
use super::{Call, Lease, Op, Value, json, routes};
use crate::surfaces::sigma::account;
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt, sync::Mutex};

pub(super) fn access(lease: &Lease, call: &Call, current: &dyn Fn() -> bool) -> Option<Value> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().ok()?;
    let grant = account::current()?;
    let binding = json!([
        grant.subject,
        grant.origin,
        lease.agent,
        lease.directory,
        lease.window
    ]);
    let digest = rune_sha::Sha256::digest(&serde_json::to_vec(&binding).ok()?);
    let name: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let file = grant.scope.join("r").join(format!("web-{name}.json"));
    if !current() {
        return None;
    }
    if call.op == Op::Save {
        let entries = call.body.as_ref()?.as_object()?;
        if entries.len() > 256
            || entries
                .iter()
                .any(|(k, v)| k.len() > 1024 || !v.is_string())
        {
            return None;
        }
        let bytes = serde_json::to_vec(&json!({"binding":binding,"entries":entries})).ok()?;
        if bytes.len() > 24 << 20 {
            return None;
        }
        let tmp = file.with_extension("pending");
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)
            .ok()?;
        out.write_all(&bytes).ok()?;
        out.sync_all().ok()?;
        if !current() {
            return None;
        }
        fs::rename(tmp, file).ok()?;
        return Some(Value::Null);
    }
    let entries = if file.try_exists().ok()? {
        if file.canonicalize().ok()? != file || file.metadata().ok()?.len() > 24 << 20 {
            return None;
        }
        let mut value: Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
        if value["binding"] != binding {
            return None;
        }
        value["entries"].take()
    } else {
        json!({})
    };
    let session = lease.session.as_deref().filter(|id| routes::removed(id).is_none());
    Some(
        json!({"session":session, "directory":lease.directory, "settings":routes::settings(lease.agent)?, "entries":entries}),
    )
}
