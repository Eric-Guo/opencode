//! A fake transport for the crate's tests: fixed replies per URL, and a record of the requests.

use std::collections::HashMap;
use std::sync::Mutex;

use bytes::Bytes;
use opencode_api::transport::{BoxFuture, Request, Response, Transport};
use opencode_local::registration::{self, Registration};

#[derive(Clone)]
pub enum Reply {
    Status(u16, String),
    Refused,
    Hang,
}

impl Reply {
    pub fn json(status: u16, body: impl Into<String>) -> Self {
        Self::Status(status, body.into())
    }

    pub fn health(status: u16) -> Self {
        Self::json(
            status,
            serde_json::json!({
                "version": "2.0.0", "pid": std::process::id(), "urls": [], "paths": { "tmp": "/tmp" }
            })
            .to_string(),
        )
    }
}

#[derive(Default)]
pub struct Server {
    replies: Mutex<HashMap<String, Vec<Reply>>>,
    requests: Mutex<Vec<(String, Option<String>)>>,
}

impl Server {
    pub fn reply(self, url: &str, reply: Reply) -> Self {
        self.replies(url, [reply])
    }

    /// Replies to `url` in order; the last one repeats.
    pub fn replies(self, url: &str, replies: impl IntoIterator<Item = Reply>) -> Self {
        self.replies.lock().unwrap().insert(url.to_owned(), replies.into_iter().collect());
        self
    }

    /// URL and `authorization` header of each request, in order.
    pub fn requests(&self) -> Vec<(String, Option<String>)> {
        self.requests.lock().unwrap().clone()
    }
}

impl Transport for Server {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, String>> {
        let authorization =
            request.headers.iter().find(|(name, _)| name == "authorization").map(|(_, value)| value.clone());
        self.requests.lock().unwrap().push((request.url.to_string(), authorization));
        let reply = match self.replies.lock().unwrap().get_mut(request.url.as_str()) {
            Some(replies) if replies.len() > 1 => replies.remove(0),
            Some(replies) => replies[0].clone(),
            None => Reply::Refused,
        };
        Box::pin(async move {
            match reply {
                Reply::Refused => Err("connection refused".to_owned()),
                Reply::Hang => std::future::pending().await,
                Reply::Status(status, body) => Ok(Response {
                    status,
                    headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                    body: Box::pin(futures_util::stream::iter([Ok(Bytes::from(body))])),
                }),
            }
        })
    }
}

pub fn registered(port: u16, password: &str) -> Registration {
    Registration {
        id: None,
        version: None,
        url: format!("http://127.0.0.1:{port}"),
        pid: std::process::id(),
        password: Some(password.into()),
        provenance: registration::provenance(std::process::id()).unwrap(),
        windows_started: None,
    }
}
