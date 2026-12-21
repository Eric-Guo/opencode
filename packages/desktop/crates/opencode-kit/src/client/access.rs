//! Optional process-wide transport boundary. Hosts without a policy retain the normal client.
//! Installation is one-way. A principal change requires a new process.
use super::Server;
use super::http::{Answer, AnswerBody};
use crate::wire_error::{WireError, WireKind};
use std::sync::OnceLock;

pub enum Phase<'a> {
    Request,
    PrepareImport(&'a mut serde_json::Value),
    Choice(Option<&'a str>),
    Dispatch(Option<&'a [u8]>, Option<&'a str>),
    Response {
        request: Option<&'a [u8]>,
        status: u16,
        bytes: &'a mut Vec<u8>,
    },
}
pub type Permit = fn(origin: &str, method: &str, path: &str, phase: Phase<'_>) -> bool;
static POLICY: OnceLock<Permit> = OnceLock::new();
pub fn install(permit: Permit) -> bool {
    POLICY.set(permit).is_ok()
}

pub(super) fn check(server: &Server, method: &'static str, path: &str) -> Result<(), WireError> {
    authorize(server, method, path, Phase::Request)
}
pub(super) fn authorize(
    server: &Server,
    method: &'static str,
    path: &str,
    phase: Phase<'_>,
) -> Result<(), WireError> {
    if POLICY
        .get()
        .is_some_and(|allow| !allow(&server.base, method, path, phase))
    {
        return Err(WireError::new(
            method,
            path,
            WireKind::Other("Account or session locked".into()),
        ));
    }
    Ok(())
}

pub(crate) fn installed() -> bool {
    POLICY.get().is_some()
}

// Check the complete choice before any switch or revert (including queue delivery).
pub(crate) fn choice(
    server: &Server,
    session: &str,
    prompt: &super::Prompt,
) -> Result<(), WireError> {
    if installed() {
        authorize(
            server,
            "POST",
            &format!("/api/session/{session}/prompt"),
            Phase::Choice(prompt.agent.as_deref()),
        )?;
    }
    Ok(())
}

// Prepare an import before serialization so the dispatch and receipt checks
// both see exactly the bytes sent to the server.
pub(super) fn encode(
    server: &Server,
    method: &'static str,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<Option<Vec<u8>>, WireError> {
    let Some(mut value) = body else { return Ok(None) };
    if installed() && method == "POST" && path == "/api/experimental/session/import" {
        authorize(server, method, path, Phase::PrepareImport(&mut value))?;
    }
    Ok(Some(value.to_string().into_bytes()))
}

pub(super) fn dispatch(
    server: &Server,
    method: &'static str,
    path: &str,
    body: Option<&[u8]>,
    headers: &[(&str, &str)],
) -> Result<(), WireError> {
    check(server, method, path)?;
    let directory = headers.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("x-opencode-directory"))
        .map(|(_, value)| *value);
    authorize(server, method, path, Phase::Dispatch(body, directory))
}

// Filter only the caller's copy, leaving shared cache entries and other readers untouched.
pub(super) fn response(
    server: &Server,
    method: &'static str,
    path: &str,
    request: Option<&[u8]>,
    mut answer: Answer,
) -> Result<Answer, WireError> {
    if installed() {
        let bytes = match &mut answer.body {
            AnswerBody::Owned(bytes) => bytes,
            #[cfg(not(target_arch = "wasm32"))]
            AnswerBody::Shared(bytes) => std::sync::Arc::make_mut(bytes),
        };
        authorize(server, method, path, Phase::Response { request, status: answer.status, bytes })?;
    }
    Ok(answer)
}
