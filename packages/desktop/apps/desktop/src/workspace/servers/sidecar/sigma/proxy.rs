//! Dev profile only. The manual endpoint comes from the private host settings file.
//! Never expose a URL or bypass list through presentation state or diagnostics.
use super::*;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manual {
    url: String,
    bypass: String,
}

fn manual(root: &Path) -> Check<Manual> {
    let path = root.join("manual-proxy.json");
    regular(&path)?;
    if fs::metadata(&path).map_err(|_| ENV)?.len() > 4096 {
        return Err(ENV);
    }
    let data: Manual =
        serde_json::from_slice(&fs::read(path).map_err(|_| ENV)?).map_err(|_| ENV)?;
    let url = url::Url::parse(&data.url).map_err(|_| ENV)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || url.port() == Some(0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || data.url.contains(['@', '\\', '%'])
        || data
            .url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ENV);
    }
    if !data.bypass.is_empty()
        && !data.bypass.split(',').all(|raw| {
            let host = raw.trim_start_matches('.');
            host == "::1"
                || !host.is_empty()
                    && !host.contains("..")
                    && host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
                    && url::Host::parse(host).is_ok()
        })
    {
        return Err(ENV);
    }
    Ok(data)
}
fn save(root: &Path, key: &str, value: &str) -> Check<()> {
    let tmp = root.join(format!(".{key}-{}", std::process::id()));
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|_| ENV)?;
    f.write_all(value.as_bytes())
        .and_then(|_| f.sync_all())
        .and_then(|_| fs::rename(tmp, root.join(key)))
        .map_err(|_| ENV)
}
fn select(root: &Path, choice: &str) -> Check<()> {
    if !managed() {
        return Err(ENV);
    }
    let mode = match choice {
        "Default" => "default",
        "Direct" => "direct",
        "Manual" => {
            manual(root)?;
            "manual"
        }
        _ => return Err(ENV),
    };
    save(root, "proxy-choice", mode)
}
fn mode(root: &Path) -> Check<&'static str> {
    let path = root.join("proxy-choice");
    if !path.try_exists().map_err(|_| ENV)? {
        return Ok("Default");
    }
    regular(&path)?;
    match fs::read_to_string(path).map_err(|_| ENV)?.as_str() {
        "default" => Ok("Default"),
        "direct" => Ok("Direct"),
        "manual" => Ok("Manual"),
        _ => Err(ENV),
    }
}
fn settings(root: &Path) -> (&'static str, Vec<String>) {
    let mut options = vec!["Default".into(), "Direct".into()];
    if manual(root).is_ok() {
        options.push("Manual".into())
    }
    (mode(root).unwrap_or("Invalid"), options)
}
static SELECTED: std::sync::Mutex<Option<&'static str>> = std::sync::Mutex::new(None);
pub(super) fn apply(root: &Path, env: &mut stage::Env) -> Check<()> {
    let selected = mode(root)?;
    if selected != "Default" {
        env.retain(|key, _| {
            !matches!(
                key.to_ascii_uppercase().as_str(),
                "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY" | "NO_PROXY"
            )
        });
    }
    if selected == "Manual" {
        let data = manual(root)?;
        for key in ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] {
            env.insert(key.into(), data.url.clone());
        }
        env.insert("NO_PROXY".into(), data.bypass);
    }
    if selected == "Direct" {
        env.insert("NODE_USE_ENV_PROXY".into(), "0".into());
    }
    let mut bypass = vec!["localhost", "127.0.0.1", "::1", "[::1]"];
    for k in ["no_proxy", "NO_PROXY"] {
        if let Some(old) = env.get(k).filter(|s| !s.is_empty()) {
            bypass.push(old)
        }
    }
    let value = bypass.join(",");
    for k in ["no_proxy", "NO_PROXY"] {
        env.insert(k.into(), value.clone());
    }
    *SELECTED.lock().map_err(|_| ENV)? = Some(selected);
    Ok(())
}
fn receipt(stamp: &Stamp, mode: &str) -> String {
    format!("{} {} {mode}", stamp.pid, stamp.created)
}
pub(super) fn pending(root: &Path, stamp: &Stamp) -> Check<()> {
    let mode = SELECTED.lock().map_err(|_| ENV)?.take().ok_or(ENV)?;
    save(root, "proxy-pending", &receipt(stamp, mode))
}
pub(super) fn publish(root: &Path, stamp: &Stamp) -> Check<()> {
    let pending = root.join("proxy-pending");
    regular(&pending)?;
    let candidate = fs::read_to_string(&pending).map_err(|_| ENV)?;
    if !["Default", "Direct", "Manual"]
        .iter()
        .any(|m| receipt(stamp, m) == candidate)
    {
        return Err(ENV);
    }
    if fs::read_to_string(root.join("proxy-mode")).ok().as_ref() == Some(&candidate) {
        return Ok(());
    }
    save(root, "proxy-mode", &candidate)
}
fn effective() -> &'static str {
    let Some(b) = ACTIVE.get().filter(|b| b.owned) else {
        return "External";
    };
    let Ok(value) = fs::read_to_string(b.root.join("proxy-mode")) else {
        return "Unknown";
    };
    ["Default", "Direct", "Manual"]
        .into_iter()
        .find(|m| receipt(&b.stamp, m) == value)
        .unwrap_or("Unknown")
}

// Only show modes. Proxy URLs and credentials remain private to the service.
static LABEL: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(crate) fn label() -> String {
    let mut cached = LABEL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    cached.get_or_insert_with(|| {
        let next = ACTIVE.get().map_or("Unknown", |b| settings(&b.root).0);
        format!("Proxy · {} · Next launch {next}", effective())
    }).clone()
}

pub(crate) fn cycle() {
    let Some(bound) = ACTIVE.get().filter(|b| b.owned) else { return };
    let (current, choices) = settings(&bound.root);
    let next = choices.iter().position(|choice| choice == current).map_or(0, |i| (i + 1) % choices.len());
    let result = select(&bound.root, &choices[next]);
    let mut cached = LABEL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    *cached = result.err().map(|_| "Proxy · Could not save".into());
}
