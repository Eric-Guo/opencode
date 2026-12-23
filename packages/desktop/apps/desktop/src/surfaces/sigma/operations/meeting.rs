use super::{Call, Op, SendFrame};
use crate::servers::sidecar::sigma;
use crate::surfaces::sigma::bridge::Lease;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[derive(Deserialize, Serialize)]
struct ProjectChoice {
    project_id: u64,
    project_name: String,
    work_package_id: u64,
}

#[derive(Deserialize)]
struct Catalog {
    grouped_by_date: BTreeMap<String, CatalogDay>,
}

#[derive(Deserialize)]
struct CatalogDay {
    projects: Vec<CatalogProject>,
}

#[derive(Deserialize)]
struct CatalogProject {
    project_id: u64,
    name: String,
    work_packages: Vec<WorkPackage>,
}

#[derive(Deserialize)]
struct WorkPackage {
    work_package_id: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Selection {
    my_todo: ProjectChoice,
}

pub(super) fn project(
    lease: &Lease,
    call: Call,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    if lease.agent != "plm-meeting"
        || call.session.is_some()
        || !call.query.is_empty()
        || !current()
    {
        return None;
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("location[directory]", &lease.directory)
        .finish();
    let location = sigma::history(&format!("/api/location?{query}"))?;
    let project = &location["project"];
    let id = project["id"].as_str().filter(|id| {
        !id.is_empty()
            && *id != "global"
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })?;
    if project["directory"] != lease.directory || !current() {
        return None;
    }

    let result = match call.op {
        Op::MeetingProject if call.item.is_none() && call.body.is_none() => {
            let value = sigma::history("/api/project")?;
            let project = value.as_array()?.iter().find(|p| p["id"] == id)?.clone();
            json!([project_view(project, id)?])
        }
        Op::MeetingProjects if call.item.is_none() && call.body.is_none() => {
            serde_json::to_value(choices()?).ok()?
        }
        Op::MeetingSelectProject if call.item.as_deref() == Some(id) => {
            let selection: Selection = serde_json::from_value(call.body?).ok()?;
            let choice = choices()?.into_iter().find(|choice| {
                choice.project_id == selection.my_todo.project_id
                    && choice.work_package_id == selection.my_todo.work_package_id
            })?;
            let (origin, auth) = sigma::web_service()?;
            let http = net_trust::build_agent(
                net_trust::agent_config_for(origin)
                    .proxy(None)
                    .max_redirects(0)
                    .http_status_as_error(false)
                    .timeout_global(Some(Duration::from_secs(10)))
                    .build(),
            );
            if !current() {
                return None;
            }
            let mut response = http
                .patch(format!("{origin}/api/project/{id}"))
                .header("Authorization", auth)
                .header("Content-Type", "application/json")
                .send(
                    serde_json::to_vec(&json!({"myTodo": choice}))
                        .ok()?
                        .as_slice(),
                )
                .ok()?;
            let status = response.status().as_u16();
            if status != 200 {
                if !current() {
                    return None;
                }
                return send(
                    status,
                    br#"{"error":"Project selection failed"}"#,
                    false,
                    None,
                );
            }
            project_view(
                serde_json::from_slice(
                    &net_trust::read_body_bytes_limited(response.body_mut(), 65536).ok()?,
                )
                .ok()?,
                id,
            )?
        }
        _ => return None,
    };
    if !current() {
        return None;
    }
    send(200, &serde_json::to_vec(&result).ok()?, false, None)
}

fn choices() -> Option<Vec<ProjectChoice>> {
    let catalog: Catalog = serde_json::from_value(sigma::identity::meeting_catalog()?).ok()?;
    let mut positions: HashMap<u64, usize> = HashMap::new();
    let mut choices: Vec<ProjectChoice> = Vec::new();
    // Match MyTodo.projects: newest names, highest work package per project,
    // and first occurrence of any work package shared between projects.
    for day in catalog.grouped_by_date.into_values().rev() {
        for project in day.projects {
            let Some(work) = project
                .work_packages
                .iter()
                .map(|work| work.work_package_id)
                .max()
            else {
                continue;
            };
            let index = *positions.entry(project.project_id).or_insert(choices.len());
            if let Some(choice) = choices.get_mut(index) {
                choice.work_package_id = choice.work_package_id.max(work);
            } else {
                choices.push(ProjectChoice {
                    project_id: project.project_id,
                    project_name: project.name,
                    work_package_id: work,
                });
            }
        }
    }
    let mut seen = HashSet::new();
    choices.retain(|choice| {
        choice.project_id > 0 && choice.work_package_id > 0 && seen.insert(choice.work_package_id)
    });
    Some(choices)
}

fn project_view(project: Value, id: &str) -> Option<Value> {
    if project["id"] != id {
        return None;
    }
    let mut project = project;
    project
        .as_object_mut()?
        .retain(|key, _| matches!(key.as_str(), "id" | "canonical" | "time" | "myTodo"));
    project["sandboxes"] = json!([]);
    Some(project)
}

pub(super) fn files(
    lease: &Lease,
    call: Call,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    if lease.agent != "plm-meeting" || call.session.is_some() || !current() {
        return None;
    }
    let workspace = Path::new(&lease.directory);
    if call.op == Op::MeetingUploadAudio {
        if call.item.is_some() || !call.query.is_empty() {
            return None;
        }
        let upload: AudioUpload = serde_json::from_value(call.body?).ok()?;
        let extension = match upload.extension.as_str() {
            extension @ ("mp3" | "m4a" | "wav") => extension,
            _ => return None,
        };
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).ok()?;
        let path = workspace.join(format!(
            "upload_{:032x}.{extension}",
            u128::from_ne_bytes(nonce)
        ));
        let bytes = STANDARD.decode(upload.base64).ok()?;
        if !current() {
            return None;
        }
        if bytes.len() > (24 << 20) - 1024 || !audio_header(extension, &bytes) {
            return send(400, br#"{"message":"Invalid audio upload"}"#, false, None);
        }
        save_recording(&path, bytes.as_slice(), bytes.len() as u64).ok()?;
        if !current() {
            return None;
        }
        return send(
            200,
            &serde_json::to_vec(&json!({"path": path})).ok()?,
            false,
            None,
        );
    }
    if call.body.is_some() {
        return None;
    }
    let result = if call.op == Op::MeetingReadFile {
        if !call.query.is_empty() {
            return None;
        }
        let path = workspace_path(workspace, call.item.as_deref()?)?;
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        let limit = 24 * 1024 * 1024 - 1024;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() > limit {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(limit + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > limit {
            return None;
        }
        json!({"base64": STANDARD.encode(bytes)})
    } else {
        if call.item.is_some() {
            return None;
        }
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("location[directory]", &lease.directory);
        let route = match call.op {
            Op::MeetingListFiles => {
                let relative = match call.query.as_slice() {
                    [] => "",
                    [(key, value)] if key == "path" => value.as_str(),
                    _ => return None,
                };
                if !workspace_path(workspace, relative)?.is_dir() {
                    return None;
                }
                query.append_pair("path", relative);
                "list"
            }
            Op::MeetingFindFiles => {
                for (key, value) in &call.query {
                    match key.as_str() {
                        "query" if value.len() <= 1024 => (),
                        "type" if matches!(value.as_str(), "file" | "directory") => (),
                        "limit" if value.parse::<u16>().is_ok_and(|v| (1..=200).contains(&v)) => (),
                        _ => return None,
                    }
                    query.append_pair(key, value);
                }
                "find"
            }
            _ => return None,
        };
        let mut value = sigma::history(&format!("/api/fs/{route}?{}", query.finish()))?;
        value["data"].as_array_mut()?.retain(|entry| {
            entry["path"]
                .as_str()
                .and_then(|path| workspace_path(workspace, path))
                .is_some()
        });
        value
    };
    if !current() {
        return None;
    }
    send(200, &serde_json::to_vec(&result).ok()?, false, None)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AudioUpload {
    extension: String,
    base64: String,
}

fn audio_header(extension: &str, bytes: &[u8]) -> bool {
    match extension {
        "mp3" => bytes.len() > 10 && (bytes.starts_with(b"ID3") || bytes[0] == 0xff && bytes[1] & 0xe0 == 0xe0),
        "wav" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE"),
        "m4a" => bytes.get(4..8) == Some(b"ftyp"),
        _ => false,
    }
}

fn workspace_path(workspace: &Path, relative: &str) -> Option<PathBuf> {
    if relative.contains('\\') || !Path::new(relative).components().all(|component| {
        matches!(component, Component::Normal(name) if !name.to_string_lossy().starts_with('.'))
    }) {
        return None;
    }
    let path = workspace.join(relative);
    (path.canonicalize().ok()?.as_path() == path.as_path()).then_some(path)
}

pub(super) fn recording(
    lease: &Lease,
    call: Call,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    use Op::*;
    if lease.agent != "plm-meeting" || !call.query.is_empty() || call.body.is_some() || !current() {
        return None;
    }
    let (origin, auth) = sigma::web_service()?;
    // The configured transcription provider allows five minutes.
    let timeout = if call.op == MeetingRecordingTranscribe { 310 } else { 50 };
    let http = net_trust::build_agent(
        net_trust::agent_config_for(origin)
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(timeout)))
            .build(),
    );
    let target = call.session.as_deref();
    let mut response = match call.op {
        MeetingRecordingStatus | MeetingRecordingStart
            if call.item.is_none() && target.is_none() =>
        {
            if call.op == MeetingRecordingStatus {
                http.get(format!("{origin}/api/audio/recording/status"))
                    .header("Authorization", &auth)
                    .call()
                    .ok()?
            } else {
                let _guard = sigma::RECORDING_START.lock().ok()?;
                if !current() {
                    return None;
                }
                http.post(format!("{origin}/api/audio/recording/start"))
                    .header("Authorization", &auth)
                    .send_empty()
                    .ok()?
            }
        }
        MeetingRecordingStop | MeetingRecordingRelease | MeetingRecordingTranscribe => {
            let id = call.item.as_deref().filter(|id| valid_recording_id(id))?;
            let file = Path::new(&lease.directory).join(format!("record_{id}.mp3"));
            match call.op {
                MeetingRecordingStop if target.is_none() => {
                    let mut audio = http
                        .post(format!("{origin}/api/audio/recording/{id}/stop"))
                        .header("Authorization", &auth)
                        .send_empty()
                        .ok()?;
                    let status = audio.status().as_u16();
                    if status != 200 {
                        return recording_error(status, &mut audio, current, send);
                    }
                    // Finish an admitted Stop even if the document departs. Only the
                    // publisher can initiate automatic transcription, never a peer retry.
                    let size = audio.headers().get("x-opencode-recording-size")?.to_str().ok()?.parse().ok()?;
                    let Ok(created) = save_recording(&file, audio.body_mut().as_reader(), size) else {
                        return send(500, br#"{"message":"Recording retained. Retry Stop to save it."}"#, false, None);
                    };
                    if !current() {
                        return None;
                    }
                    return send(
                        200,
                        &serde_json::to_vec(
                            &json!({"recordingID": id, "path": file.file_name()?.to_str()?, "created": created}),
                        )
                        .ok()?,
                        false,
                        None,
                    );
                }
                MeetingRecordingRelease if target.is_none() => {
                    let _saved = open_recording(&file).ok()?;
                    http.post(format!("{origin}/api/audio/recording/{id}/release"))
                        .header("Authorization", &auth)
                        .send_empty()
                        .ok()?
                }
                MeetingRecordingTranscribe => {
                    let session = target
                        .filter(|id| super::routes::valid_id(id) && super::owned(lease, id))?;
                    if !sigma::verify_target(session, lease.agent, Path::new(&lease.directory))
                        || !current()
                    {
                        return None;
                    }
                    let audio = open_recording(&file).ok()?;
                    let directory =
                        url::form_urlencoded::byte_serialize(lease.directory.as_bytes())
                            .collect::<String>()
                            .replace('+', "%20");
                    http.post(format!("{origin}/api/audio/transcriptions/{session}"))
                        .header("Authorization", &auth)
                        .header("x-opencode-directory", directory)
                        .header("Content-Type", "audio/mpeg")
                        .send(audio)
                        .ok()?
                }
                _ => return None,
            }
        }
        _ => return None,
    };
    let status = response.status().as_u16();
    if !current() {
        return None;
    }
    if !(200..300).contains(&status) {
        return recording_error(status, &mut response, current, send);
    }
    match call.op {
        MeetingRecordingRelease => send(status, b"", false, None),
        MeetingRecordingTranscribe => {
            let bytes = net_trust::read_body_bytes_limited(response.body_mut(), 32 << 20).ok()?;
            let reply: Value = serde_json::from_slice(&bytes).ok()?;
            let message = &reply["data"];
            let id = message["id"].as_str()?;
            if message["type"] != "assistant" || !message["content"].as_array()?.iter().any(|part| {
                part["type"] == "tool" && part["name"] == "audio_transcriptions"
                    && part["state"]["status"] == "completed"
                    && part["state"]["content"].as_array().is_some_and(|content| content.iter().any(|item| {
                        item["type"] == "text" && item["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                    }))
            }) {
                return send(502, br#"{"message":"No completed transcript"}"#, false, target);
            }
            send(status, &serde_json::to_vec(&json!({"messageID": id})).ok()?, false, target)
        }
        _ => {
            let bytes = net_trust::read_body_bytes_limited(response.body_mut(), 65536).ok()?;
            if !current() {
                return None;
            }
            send(status, &bytes, false, None)
        }
    }
}

fn valid_recording_id(id: &str) -> bool {
    id.len() == 36
        && id.split('-').map(str::len).eq([8, 4, 4, 4, 12])
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn open_recording(path: &Path) -> std::io::Result<File> {
    use std::io::{Error, ErrorKind};
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() == 0 {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "Invalid saved recording",
        ));
    }
    Ok(file)
}

fn save_recording(path: &Path, mut source: impl Read, size: u64) -> std::io::Result<bool> {
    use std::io::{Error, ErrorKind};
    if let Ok(mut saved) = open_recording(path) {
        let mut block = [0; 8192];
        let mut incoming = [0; 8192];
        if saved.metadata()?.len() != size {
            return Err(Error::new(ErrorKind::InvalidData, "Recording size mismatch"));
        }
        loop {
            let n = saved.read(&mut block)?;
            if n == 0 {
                return Ok(false);
            }
            source.read_exact(&mut incoming[..n])?;
            if block[..n] != incoming[..n] {
                return Err(Error::new(ErrorKind::InvalidData, "Recording mismatch"));
            }
        }
    }
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).map_err(Error::other)?;
    let temporary = path.with_file_name(format!(".record-{:032x}.tmp", u128::from_ne_bytes(nonce)));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    let result = std::io::copy(&mut source, &mut file).and_then(|written| {
        if written == 0 || written != size {
            return Err(Error::new(ErrorKind::InvalidData, "Incomplete recording"));
        }
        file.sync_all()?;
        fs::hard_link(&temporary, path)
    });
    let removed = fs::remove_file(&temporary);
    result.and(removed).map(|()| true)
}

fn recording_error(
    status: u16,
    response: &mut ureq::http::Response<ureq::Body>,
    current: &dyn Fn() -> bool,
    send: &mut SendFrame<'_>,
) -> Option<()> {
    let bytes = net_trust::read_body_bytes_limited(response.body_mut(), 65536).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let message = value["message"]
        .as_str()
        .unwrap_or("Recording request failed");
    if !current() {
        return None;
    }
    send(
        status,
        &serde_json::to_vec(&json!({"message": message})).ok()?,
        false,
        None,
    )
}
