use super::{binding, lock};
use binding::{current, denied, get};
use opencode_kit::client::local;
use std::io::{self, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use ureq::http::{HeaderValue, Response};

pub(super) struct Presence {
    body: ureq::BodyReader<'static>,
    attempt: String,
}

fn response(result: Result<Response<ureq::Body>, ureq::Error>) -> io::Result<Response<ureq::Body>> {
    let reply = result.map_err(|_| denied())?;
    match reply.status().as_u16() {
        401 | 403 => lock(),
        200 if reply
            .headers()
            .get("cache-control")
            .is_some_and(|v| v == "no-store") =>
        {
            Ok(reply)
        }
        _ => Err(denied()),
    }
}

fn endpoint(path: &str) -> String {
    format!("http://127.0.0.1:{}/_desktop/{path}", get().port)
}

fn control(ready: Arc<AtomicBool>) -> ureq::Agent {
    local::control(Instant::now() + Duration::from_millis(1800), ready)
}

pub(super) fn open() -> io::Result<Presence> {
    let ready = Arc::new(AtomicBool::new(false));
    let agent = control(ready.clone());
    let reply = response(
        agent
            .get(endpoint("presence"))
            .header("Authorization", get().authorization())
            .call(),
    )?;
    let attempt = reply
        .headers()
        .get("x-sigma-attempt")
        .and_then(|v| v.to_str().ok())
        .filter(|s| s.len() == 36 && s.bytes().all(|b| b == b'-' || b.is_ascii_hexdigit()))
        .ok_or_else(denied)?
        .to_owned();
    let mut body = reply.into_body().into_reader();
    // Read decoded bytes. HTTP chunks and TCP reads can split this line anywhere.
    let mut ack = [0; 6];
    body.read_exact(&mut ack)?;
    if &ack != b"ready\n" {
        return Err(denied());
    }
    ready.store(true, Ordering::Release);
    Ok(Presence { body, attempt })
}

fn verify(permission: Option<(&str, &str)>) -> io::Result<()> {
    let b = get();
    let agent = control(Arc::default());
    let reply = match permission {
        Some((key, attempt)) => {
            if !binding::secret(key) {
                return Err(denied());
            }
            let mut value = HeaderValue::from_str(key).map_err(|_| denied())?;
            value.set_sensitive(true);
            agent
                .post(endpoint("lite"))
                .header("Authorization", b.authorization())
                .header("X-Sigma-Permission", value)
                .header("X-Sigma-Attempt", attempt)
                .send_empty()
        }
        None => agent
            .get(endpoint("lite"))
            .header("Authorization", b.authorization())
            .call(),
    };
    let mut bytes = Vec::new();
    response(reply)?
        .into_body()
        .into_reader()
        .take(2049)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 2048 {
        return Err(denied());
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes)?;
    if value["status"] != "verified" {
        return Err(denied());
    }
    if value["instance"] != b.instance
        || value["scope"] != b.scope
        || value["generation"] != b.generation
    {
        lock()
    }
    current()
}

pub(super) fn activate(presence: Presence, key: &str) -> io::Result<()> {
    verify(Some((key, &presence.attempt)))?;
    step(Event::Activated);
    let attempt = presence.attempt.clone();
    watch(presence);
    // Optional receipt only shortens the original reservation. Never delay
    // opening or withdraw a committed host if this independent exchange fails.
    std::thread::spawn(move || {
        let _ = control(Arc::default())
            .post(endpoint("presence"))
            .header("Authorization", get().authorization())
            .header("X-Sigma-Attempt", attempt)
            .send_empty();
    });
    Ok(())
}

#[derive(Clone, Copy)]
enum Stream {
    Open,
    Missing,
}
#[derive(Clone, Copy)]
enum State {
    Preparing,
    Live(u64, Instant),
    Checking(u64, Stream),
    Paused(u64, Stream),
}
enum Event {
    Activated,
    Lost,
    Uncertain,
    Demand(bool),
    Verified(u64),
    Exhausted(u64),
}
enum Action {
    Allow,
    Block,
    Join,
    Verify(u64, Stream),
}

static STATE: Mutex<State> = Mutex::new(State::Preparing);
static CHANGED: Condvar = Condvar::new();

fn step(event: Event) -> Action {
    let mut state = STATE.lock().unwrap();
    let next = match (*state, event) {
        (State::Preparing, Event::Activated) => State::Live(1, Instant::now()),
        (State::Live(n, last), Event::Demand(false))
            if last.elapsed() <= Duration::from_secs(30) =>
        {
            State::Live(n, Instant::now())
        }
        (State::Live(n, _), Event::Demand(_) | Event::Uncertain) => {
            State::Checking(n, Stream::Open)
        }
        (State::Live(n, _) | State::Checking(n, Stream::Open), Event::Lost) => {
            State::Checking(n + 1, Stream::Missing)
        }
        (State::Paused(n, _), Event::Lost) => State::Paused(n + 1, Stream::Missing),
        (State::Paused(n, stream), Event::Demand(_)) => State::Checking(n, stream),
        (State::Checking(..), Event::Demand(_)) => return Action::Join,
        (State::Checking(n, _), Event::Verified(ticket)) if n == ticket => {
            State::Live(n, Instant::now())
        }
        (State::Checking(n, stream), Event::Exhausted(ticket)) if n == ticket => {
            State::Paused(n + 1, stream)
        }
        _ => return Action::Block,
    };
    *state = next;
    CHANGED.notify_all();
    match next {
        State::Checking(n, stream) => Action::Verify(n, stream),
        State::Live(..) => Action::Allow,
        _ => Action::Block,
    }
}

pub(super) fn epoch() -> Option<u64> {
    match *STATE.lock().unwrap() {
        State::Live(n, _) => Some(n),
        _ => None,
    }
}

fn watch(mut presence: Presence) {
    std::thread::spawn(move || {
        let _ = presence.body.read(&mut [0; 1]);
        drop(presence);
        if let Action::Verify(n, stream) = step(Event::Lost) {
            reconcile(n, stream);
        }
    });
}

pub(super) fn uncertain() {
    if let Action::Verify(n, stream) = step(Event::Uncertain) {
        std::thread::spawn(move || {
            reconcile(n, stream);
        });
    }
}

pub(super) fn check(force: bool) -> bool {
    match step(Event::Demand(force)) {
        Action::Allow => true,
        Action::Block => false,
        Action::Verify(n, stream) => reconcile(n, stream),
        Action::Join => {
            let (state, _) = CHANGED
                .wait_timeout_while(STATE.lock().unwrap(), Duration::from_secs(12), |s| {
                    matches!(s, State::Checking(..))
                })
                .unwrap();
            matches!(*state, State::Live(..))
        }
    }
}

fn reconcile(ticket: u64, stream: Stream) -> bool {
    for delay in [0, 150, 600] {
        std::thread::sleep(Duration::from_millis(delay));
        if !matches!(*STATE.lock().unwrap(), State::Checking(n, _) if n == ticket) {
            return false;
        }
        if verify(None).is_err() {
            continue;
        }
        let replacement = match stream {
            Stream::Missing => match open() {
                Ok(p) => Some(p),
                Err(_) => continue,
            },
            Stream::Open => None,
        };
        if !matches!(step(Event::Verified(ticket)), Action::Allow) {
            return false;
        }
        if let Some(p) = replacement {
            watch(p);
        }
        return true;
    }
    step(Event::Exhausted(ticket));
    false
}
