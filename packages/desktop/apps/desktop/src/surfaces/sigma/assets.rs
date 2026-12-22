//! Read-only Vite output. No RPC, cookies, redirects, path decoding or file scheme.
//! This listener has no connection to the authenticated service.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

pub(super) fn origin(agent: &str) -> Option<&'static str> {
    static SHARED: OnceLock<String> = OnceLock::new();
    static MEETING: OnceLock<String> = OnceLock::new();
    let (site, folder) = match agent {
        "7777" | "cybros-bi" => (&SHARED, "sigma-web"),
        "plm-meeting" => (&MEETING, "sigma-meeting"),
        _ => return None,
    };
    if let Some(origin) = site.get() {
        return Some(origin);
    }
    let origin = listen(folder)?;
    Some(site.get_or_init(|| origin))
}

fn listen(folder: &str) -> Option<String> {
    let root = std::env::current_exe()
        .ok()?
        .parent()?
        .parent()?
        .join(folder);
    if !root.join("index.html").is_file() || root.canonicalize().ok()? != root {
        return None;
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let address = listener.local_addr().ok()?.to_string();
    let origin = format!("http://{address}");
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            if serve(&root, &address, &mut stream).is_none() {
                let _sent =
                    stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            }
        }
    });
    Some(origin)
}

fn serve(root: &Path, host: &str, stream: &mut TcpStream) -> Option<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .ok()?;
    let mut lines = BufReader::new(stream.take(16384)).lines();
    let request = lines.next()?.ok()?;
    let path = request.strip_prefix("GET /")?.strip_suffix(" HTTP/1.1")?;
    if !matches!(path, "index.html" | "oc-theme-preload.js")
        && !path.starts_with("assets/")
        && !path.starts_with("favicon-")
    {
        return None;
    }
    if path
        .split('/')
        .any(|part| part.is_empty() || part.starts_with('.'))
    {
        return None;
    }
    let mut matched = false;
    loop {
        let line = lines.next()?.ok()?;
        if line.is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("host")
        {
            if matched || value.trim() != host {
                return None;
            }
            matched = true;
        }
    }
    if !matched {
        return None;
    }
    let file = root.join(path);
    if file.canonicalize().ok()? != file || !file.is_file() {
        return None;
    }
    let mime = match file.extension()?.to_str()? {
        "html" if path == "index.html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "json" => "application/json",
        _ => return None,
    };
    let mut source = std::fs::File::open(file).ok()?;
    let size = source.metadata().ok()?.len();
    let csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {size}\r\nContent-Security-Policy: {csp}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n").ok()?;
    std::io::copy(&mut source, stream).ok()?;
    Some(())
}
