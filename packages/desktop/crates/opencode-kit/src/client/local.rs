//! Optional host-owned loopback binding. Server.base stays the logical storage
//! key. Only the native transports see the actual destination and credential.
use crate::wire_error::{WireError, WireKind};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use ureq::http::HeaderValue;
use ureq::unversioned::resolver::DefaultResolver;
use ureq::unversioned::transport::{
    Buffers, ConnectionDetails, Connector, LazyBuffers, NextTimeout, ShutdownHandle, Transport,
};

struct Link {
    port: u16,
    endpoint: String,
    authorization: HeaderValue,
    verify: fn(&TcpStream) -> io::Result<()>,
    epoch: fn() -> Option<u64>,
}

static LINK: OnceLock<Link> = OnceLock::new();

pub fn install(
    port: u16,
    mut authorization: HeaderValue,
    verify: fn(&TcpStream) -> io::Result<()>,
    epoch: fn() -> Option<u64>,
) -> bool {
    authorization.set_sensitive(true);
    LINK.set(Link {
        port,
        endpoint: format!("http://127.0.0.1:{port}"),
        authorization,
        verify,
        epoch,
    })
    .is_ok()
}

pub(super) fn endpoint(base: &str) -> &str {
    LINK.get().map_or(base, |link| link.endpoint.as_str())
}

pub(super) fn authorization() -> Option<&'static HeaderValue> {
    LINK.get().map(|link| &link.authorization)
}

pub(super) fn epoch() -> Option<u64> {
    LINK.get().map_or(Some(0), |link| (link.epoch)())
}

// A recovered link can be live again while an old response is still buffered.
// Capture after authorization (which can itself restore a paused link), never
// on a pooled socket. Unmanaged transports always use the same generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Generation(u64);

impl Generation {
    pub(super) fn capture(method: &'static str, path: &str) -> Result<Self, WireError> {
        epoch().map(Self).ok_or_else(|| Self::changed(method, path))
    }

    pub(super) fn current(self) -> bool {
        epoch() == Some(self.0)
    }

    pub(super) fn check(self, method: &'static str, path: &str) -> Result<(), WireError> {
        if self.current() {
            return Ok(());
        }
        Err(Self::changed(method, path))
    }

    fn changed(method: &'static str, path: &str) -> WireError {
        WireError::new(method, path, WireKind::Other("binding changed".into()))
    }

    pub(super) fn reader(self, body: &mut ureq::Body) -> impl Read + '_ {
        CheckedReader {
            binding: self,
            inner: body.as_reader(),
        }
    }
}

struct CheckedReader<'a> {
    binding: Generation,
    inner: ureq::BodyReader<'a>,
}

impl Read for CheckedReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if !self.binding.current() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let count = self.inner.read(buf)?;
        if !self.binding.current() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(count)
    }
}

pub(super) fn verify(socket: &TcpStream) -> io::Result<()> {
    if let Some(link) = LINK.get() {
        if socket.peer_addr()? != (Ipv4Addr::LOCALHOST, link.port).into() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        (link.verify)(socket)?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
enum Mode {
    Application,
    Control {
        deadline: Instant,
        ready: Arc<AtomicBool>,
    },
}

impl Mode {
    fn timeout(&self, requested: Option<Duration>) -> io::Result<Option<Duration>> {
        match self {
            Self::Application if epoch().is_none() => Err(io::ErrorKind::PermissionDenied.into()),
            Self::Control { deadline, ready } if !ready.load(Ordering::Acquire) => {
                let left = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or(io::ErrorKind::TimedOut)?;
                Ok(Some(requested.map_or(left, |d| left.min(d))))
            }
            _ => Ok(requested),
        }
    }
}

// Each control stream is independent of application pooling and cancellation.
// Only a completely decoded opening record turns off its handshake deadline.
pub fn control(deadline: Instant, ready: Arc<AtomicBool>) -> ureq::Agent {
    let config = net_trust::agent_config_for("http://127.0.0.1")
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_response_header_size(8192)
        .max_idle_connections(0)
        .build();
    ureq::Agent::with_parts(
        config,
        Mode::Control { deadline, ready },
        DefaultResolver::default(),
    )
}

pub(super) fn agent(
    config: ureq::config::ConfigBuilder<ureq::typestate::AgentScope>,
) -> ureq::Agent {
    if LINK.get().is_none() {
        return net_trust::build_agent(config.build());
    }
    ureq::Agent::with_parts(
        config.proxy(None).build(),
        Mode::Application,
        DefaultResolver::default(),
    )
}

struct Socket {
    tcp: Arc<TcpStream>,
    buffers: LazyBuffers,
    mode: Mode,
}

impl std::fmt::Debug for Socket {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("local transport")
    }
}

// The stock TCP connector hides its stream. Verify the accepted reverse
// tuple before giving ureq anything it can write to, including on pool misses.
impl Connector<()> for Mode {
    type Out = Socket;

    fn connect(
        &self,
        details: &ConnectionDetails<'_>,
        _: Option<()>,
    ) -> Result<Option<Socket>, ureq::Error> {
        let link = LINK
            .get()
            .ok_or(io::ErrorKind::PermissionDenied)
            .map_err(io::Error::from)?;
        if details.needs_tls()
            || details.uri.host() != Some("127.0.0.1")
            || details.uri.port_u16() != Some(link.port)
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
        }
        let timeout = self.timeout(Some(Duration::from_secs(1)))?.unwrap();
        let tcp = Arc::new(TcpStream::connect_timeout(
            &(Ipv4Addr::LOCALHOST, link.port).into(),
            timeout,
        )?);
        let cancel: Arc<dyn ShutdownHandle> = tcp.clone();
        (details.register_shutdown)(Arc::downgrade(&cancel))?;
        verify(&tcp)?;
        let buffers = LazyBuffers::new(
            details.config.input_buffer_size(),
            details.config.output_buffer_size(),
        );
        Ok(Some(Socket {
            tcp,
            buffers,
            mode: self.clone(),
        }))
    }
}

impl Transport for Socket {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, count: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.tcp.set_write_timeout(
            self.mode
                .timeout(timeout.for_write().not_zero().map(|d| *d))?,
        )?;
        (&*self.tcp).write_all(&self.buffers.output()[..count])?;
        Ok(())
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        self.tcp.set_read_timeout(
            self.mode
                .timeout(timeout.for_read().not_zero().map(|d| *d))?,
        )?;
        let count = (&*self.tcp).read(self.buffers.input_append_buf())?;
        self.buffers.input_appended(count);
        Ok(count != 0)
    }

    fn is_open(&mut self) -> bool {
        if self.tcp.set_nonblocking(true).is_err() {
            return false;
        }
        let idle = matches!(self.tcp.peek(&mut [0u8; 1]), Err(error) if error.kind() == io::ErrorKind::WouldBlock);
        self.tcp.set_nonblocking(false).is_ok() && idle
    }
}
