//! Verify the configured agents against their own service locations before admission.
use super::*;

pub(super) fn capabilities(
    g: &Grant,
    root: &Path,
    info: &probe::Info,
    stamp: &Stamp,
    file: &Path,
) -> Check<()> {
    if identity::authorized("cybros-bi") {
        let bi = root.join("work/BI");
        directory(&bi)?;
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("location[directory]", bi.to_str().ok_or(ROOT)?)
            .finish();
        let until = Instant::now() + Duration::from_secs(6);
        loop {
            if !g.current() || !same(file, stamp) {
                return Err(BIND);
            }
            if get(info, &format!("/api/agent?{query}")).is_ok_and(|v| {
                v["data"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|a| a["id"] == "cybros-bi"))
            }) {
                break;
            }
            if Instant::now() >= until {
                return Err(CAPS);
            }
            thread::sleep(Duration::from_millis(250));
        }
    }
    if !identity::authorized("7777") {
        return Ok(());
    }
    let loc = root.join("work/7777");
    directory(&loc)?;
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("location[directory]", loc.to_str().ok_or(ROOT)?)
        .finish();
    let until = Instant::now() + Duration::from_secs(6);
    let mut seen = [false; 3];
    let mut delay = WAIT;
    loop {
        if !g.current() || !same(file, stamp) {
            return Err(BIND);
        }
        for (n, (path, id, label)) in [
            ("agent", "7777", "ready-agent"),
            (
                "skill",
                g.skill.as_deref().unwrap_or("step-one"),
                "ready-skill",
            ),
            (
                "experimental/debug/agent/7777/tool",
                g.tool.as_deref().unwrap_or("read"),
                "ready-tool",
            ),
        ]
        .iter()
        .enumerate()
        {
            if seen[n] {
                continue;
            }
            if Instant::now() >= until {
                return Err(CAPS);
            }
            let Ok(value) = get(info, &format!("/api/{path}?{query}")) else {
                continue;
            };
            let data = &value["data"];
            if data.get(*id).is_some()
                || data.as_array().is_some_and(|a| {
                    a.iter().any(|x| {
                        let (primary, fallback) = if n == 1 {
                            ("name", "id")
                        } else {
                            ("id", "name")
                        };
                        x.get(primary)
                            .or_else(|| x.get(fallback))
                            .is_some_and(|value| value == *id)
                    })
                })
            {
                seen[n] = true;
                trace(root, label);
            }
        }
        if seen == [true; 3] {
            return Ok(());
        }
        if delay == WAIT {
            trace(root, "discovering");
        }
        thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_millis(500));
    }
}

// A cold agent list can be incomplete. Missing or inconsistent evidence excludes
// this optional destination without changing the other startup requirements.
pub(super) fn meeting(
    g: &Grant,
    global: &Value,
    info: &probe::Info,
    stamp: &Stamp,
    file: &Path,
    wait: Duration,
) -> bool {
    let Some(hidden) = global["hide_agents"].as_array() else {
        return false;
    };
    if global["clerk_code"] != g.subject
        || hidden
            .iter()
            .any(|id| id.as_str().is_none_or(|s| s == "plm-meeting"))
    {
        return false;
    }
    let path = g.scope.join("e/work/agent-plm-meeting");
    let Some(dir) = path.to_str() else {
        return false;
    };
    if directory(&path).is_err() {
        return false;
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("location[directory]", dir)
        .finish();
    let url = format!("/api/agent?{query}");
    let until = Instant::now() + wait;
    loop {
        if !g.current() || !same(file, stamp) {
            return false;
        }
        let Ok(reply) = get(info, &url) else {
            return false;
        };
        if reply["location"]["directory"] != dir || reply["location"].get("workspaceID").is_some() {
            return false;
        }
        let Some(list) = reply["data"].as_array() else {
            return false;
        };
        let mut agents = list.iter().filter(|a| a["id"] == "plm-meeting");
        if let Some(agent) = agents.next() {
            return agents.next().is_none()
                && agent["hidden"] == false
                && matches!(agent["mode"].as_str(), Some("primary" | "all"))
                && agent.get("disabled").is_none_or(|v| v == false);
        }
        if Instant::now() >= until {
            return false;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

// A withdrawal must observe even a Start already dispatched by a different window.
pub(crate) static RECORDING_START: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(super) fn renew(g: &Grant) -> bool {
    let Some(b) = ACTIVE.get() else { return false };
    if !meeting_available() {
        return true;
    }
    let Ok((info, hash)) = read(&b.file) else {
        return false;
    };
    if info.url != b.origin || hash != b.stamp.registration || !same(&b.file, &b.stamp) {
        return false;
    }
    let Ok(global) = get(&info, "/global/config") else {
        return false;
    };
    if global["clerk_code"] != g.subject {
        return false;
    }
    // A service-side profile removal retires just the optional lease until relaunch.
    // Changed SSO restrictions still trigger account-wide withdrawal in identity::renew.
    if !meeting(g, &global, &info, &b.stamp, &b.file, Duration::ZERO) {
        b.meeting.store(false, std::sync::atomic::Ordering::Release);
        if b.owned {
            let Ok(_guard) = RECORDING_START.lock() else { return false };
            return stop_recording(&info, b).is_some();
        }
    }
    true
}

// The document is already retired. Leave the result in the service for the next
// authorized Stop or the service shutdown finalizer. A failed stop falls through
// to the normal account withdrawal and verified owned-service shutdown.
fn stop_recording(info: &probe::Info, b: &Bound) -> Option<()> {
    let status = get(info, "/api/audio/recording/status").ok()?;
    if !status["active"].as_bool()? {
        return Some(());
    }
    let id = status["recordingID"].as_str()?;
    if id.len() != 36 || !id.bytes().all(|v| v.is_ascii_hexdigit() || v == b'-')
        || !same(&b.file, &b.stamp)
    {
        return None;
    }
    let http = net_trust::build_agent(
        net_trust::agent_config_for(&info.url)
            .proxy(None)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(5)))
            .build(),
    );
    let mut response = http
        .post(format!("{}/api/audio/recording/{id}/stop", info.url))
        .header("Authorization", probe::auth_header(info.password.as_deref())?)
        .send_empty()
        .ok()?;
    (response.status().as_u16() == 200).then_some(())?;
    std::io::copy(&mut response.body_mut().as_reader(), &mut std::io::sink()).ok()?;
    Some(())
}
