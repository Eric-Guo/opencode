//! When more notices arrive than fit in the peer FIFO, recover their IDs
//! from the service index. Pages carry no authority: matching IDs still go
//! through the normal metadata, agent and Job link checks.
use crate::servers::sidecar::sigma;
use crate::surfaces::sigma::account;
use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, sync_channel};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) enum Overflow {
    #[default]
    Idle,
    Active(Box<Run>),
}

// One page reader per peer. A failing cursor yields the reader to a
// later batch, whose IDs may be on an earlier, healthy page.
#[derive(Default)]
pub(super) struct Run {
    seed: RandomState,
    pending: Option<Box<Filter>>,
    reader: Reader,
    retry: Option<Retry>,
}

#[derive(Default)]
enum Reader {
    #[default]
    Idle,
    Reading {
        ids: Receiver<Message>,
        owner: Arc<Filter>,
    },
}

struct Retry {
    filter: Arc<Filter>,
    page: Box<Page>,
    ready: Instant,
}

enum Message {
    Found(String),
    Failed(Box<Page>),
}

pub(super) struct Scan {
    owner: Weak<Filter>,
    send: SyncSender<Message>,
    page: Box<Page>,
    start: Start,
}

enum Start {
    Fresh,
    Before(String),
    Resume,
}

struct Batch {
    ids: Vec<String>,
    next: Option<String>,
}

struct Page {
    path: String,
    number: usize,
    recent: VecDeque<u64>,
    checkpoint: Option<u64>,
}

impl Default for Page {
    fn default() -> Self {
        Self {
            path: "/api/session?limit=64".into(),
            number: 1,
            recent: VecDeque::with_capacity(32),
            checkpoint: None,
        }
    }
}

// A fixed-size membership filter bounds the peer even for a burst larger
// than the entire first page. Collisions only cost another verified read.
#[derive(Clone, Default)]
struct Filter {
    seed: RandomState,
    bits: [[u64; 32]; 8],
}

impl Filter {
    fn positions(&self, id: &str) -> [(usize, usize, u64); 2] {
        let hash = self.seed.hash_one(id);
        [hash, hash >> 32].map(|n| {
            (
                (n >> 11) as usize & 7,
                (n >> 6) as usize & 31,
                1 << (n & 63),
            )
        })
    }

    fn add(&mut self, id: &str) {
        for (i, j, mask) in self.positions(id) {
            self.bits[i][j] |= mask;
        }
    }

    fn matches(&self, id: &str) -> bool {
        self.positions(id)
            .into_iter()
            .all(|(i, j, mask)| self.bits[i][j] & mask != 0)
    }
}

pub(super) enum Event<'a> {
    Missed(&'a str),
    Poll,
}

pub(super) enum Effect {
    None,
    Scan(Scan),
    Found(String),
}

impl Overflow {
    pub(super) fn step(&mut self, event: Event<'_>) -> Effect {
        match event {
            Event::Missed(id) => {
                if matches!(self, Self::Idle) {
                    *self = Self::Active(Box::default());
                }
                if let Self::Active(run) = self {
                    run.pending
                        .get_or_insert_with(|| {
                            Box::new(Filter {
                                seed: run.seed.clone(),
                                ..Filter::default()
                            })
                        })
                        .add(id);
                }
            }
            Event::Poll => {
                if let Self::Active(run) = self {
                    let effect = run.poll();
                    if matches!(run.reader, Reader::Idle)
                        && run.retry.is_none()
                        && run.pending.is_none()
                    {
                        *self = Self::Idle;
                    }
                    return effect;
                }
            }
        }
        Effect::None
    }
}

impl Run {
    fn poll(&mut self) -> Effect {
        if let Reader::Reading { ids, owner } = &self.reader {
            match ids.try_recv() {
                Ok(Message::Found(id)) => return Effect::Found(id),
                Ok(Message::Failed(page)) => {
                    if let Some(retry) = &mut self.retry {
                        // Batches blocked on the same cursor resume together.
                        // If the index shifted, search again from the top.
                        let filter = Arc::make_mut(&mut retry.filter);
                        for (a, b) in filter
                            .bits
                            .iter_mut()
                            .flatten()
                            .zip(owner.bits.iter().flatten())
                        {
                            *a |= *b;
                        }
                        if retry.page.path != page.path {
                            *retry.page = Page::default();
                        }
                    } else {
                        self.retry = Some(Retry {
                            filter: owner.clone(),
                            page,
                            ready: Instant::now() + Duration::from_secs(2),
                        });
                    }
                }
                Err(TryRecvError::Disconnected) => (),
                Err(TryRecvError::Empty) => return Effect::None,
            }
            self.reader = Reader::Idle;
        }

        let (owner, page, start) =
            if let Some(retry) = self.retry.take_if(|r| r.ready <= Instant::now()) {
                (retry.filter, retry.page, Start::Resume)
            } else if let Some(filter) = self.pending.take() {
                // Do not repeat the failed page's quick retries for every batch.
                let start = self
                    .retry
                    .as_ref()
                    .map_or(Start::Fresh, |r| Start::Before(r.page.path.clone()));
                (Arc::from(filter), Box::default(), start)
            } else {
                return Effect::None;
            };
        let (send, ids) = sync_channel(32);
        let scan = Scan {
            owner: Arc::downgrade(&owner),
            send,
            page,
            start,
        };
        self.reader = Reader::Reading { ids, owner };
        Effect::Scan(scan)
    }
}

impl Scan {
    pub(super) fn run(mut self) {
        let mut delays = match self.start {
            Start::Resume => &super::DELAYS[..1],
            _ => &super::DELAYS[..],
        };
        loop {
            if matches!(&self.start, Start::Before(path) if *path == self.page.path) {
                break;
            }
            let result = super::retry(delays.iter().copied(), || self.read());
            let batch = match result {
                Ok(Some(page)) => page,
                Ok(None) => return,
                Err(()) => break,
            };
            for id in batch.ids {
                if self.send.send(Message::Found(id)).is_err() {
                    return;
                }
            }
            let Some(cursor) = batch.next else { return };
            let Some(filter) = self.owner.upgrade() else {
                return;
            };
            // Catch short cycles before revisiting pages, and longer ones
            // using a checkpoint at doubling intervals with bounded space.
            let page = &mut self.page;
            let mark = filter.seed.hash_one(&cursor);
            if page.checkpoint == Some(mark) || page.recent.contains(&mark) {
                return;
            }
            if page.number.is_power_of_two() {
                page.checkpoint = Some(mark);
            }
            if page.recent.len() == 32 {
                page.recent.pop_front();
            }
            page.recent.push_back(mark);
            page.number += 1;
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("cursor", &cursor)
                .finish();
            page.path = format!("/api/session?limit=64&{query}");
            delays = &super::DELAYS;
        }
        drop(self.send.send(Message::Failed(self.page)));
    }

    fn read(&self) -> Result<Option<Batch>, ()> {
        if self.owner.strong_count() == 0
            || !account::current().is_some_and(account::Grant::current)
        {
            return Ok(None);
        }
        let list = sigma::history(&self.page.path).ok_or(())?;
        let Some(filter) = self.owner.upgrade() else {
            return Ok(None);
        };
        // Validate the entire page before publishing IDs. A bad row or
        // cursor must not silently terminate a still-incomplete traversal.
        let mut ids = Vec::new();
        for row in list["data"].as_array().ok_or(())? {
            let id = row["id"].as_str().filter(|id| super::valid(id)).ok_or(())?;
            if filter.matches(id) {
                ids.push(id.to_owned());
            }
        }
        let cursor = list["cursor"].as_object().ok_or(())?;
        let next = cursor
            .get("next")
            .map(|v| {
                v.as_str()
                    .filter(|c| !c.is_empty() && c.len() <= 4096)
                    .map(str::to_owned)
                    .ok_or(())
            })
            .transpose()?;
        Ok(Some(Batch { ids, next }))
    }
}
