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
