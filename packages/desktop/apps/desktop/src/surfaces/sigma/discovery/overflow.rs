//! When more notices arrive than fit in the peer FIFO, recover their IDs
//! from the service index. Pages carry no authority: matching IDs still go
//! through the normal metadata, agent and Job link checks.
use crate::servers::sidecar::sigma;
use crate::surfaces::sigma::account;
use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, sync_channel};
use std::sync::{Arc, Weak};

#[derive(Default)]
pub(super) enum Overflow {
    #[default]
    Idle,
    Queued(Box<Filter>),
    Reading {
        ids: Receiver<String>,
        _owner: Arc<Filter>,
        // A new notice may refer to a page already consumed.
        next: Option<Box<Filter>>,
    },
}

// A fixed-size membership filter bounds the peer even for a burst larger
// than the entire first page. Collisions only cost another verified read.
#[derive(Default)]
pub(super) struct Filter {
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
    Scan(Weak<Filter>, SyncSender<String>),
    Found(String),
}

impl Overflow {
    pub(super) fn step(&mut self, event: Event<'_>) -> Effect {
        match event {
            Event::Missed(id) => match self {
                Self::Idle => {
                    let mut filter = Box::<Filter>::default();
                    filter.add(id);
                    *self = Self::Queued(filter);
                }
                Self::Queued(filter) => filter.add(id),
                Self::Reading { next, .. } => next.get_or_insert_default().add(id),
            },
            Event::Poll => match self {
                Self::Idle => (),
                Self::Queued(_) => {
                    let (send, ids) = sync_channel(32);
                    let Self::Queued(filter) = std::mem::take(self) else {
                        unreachable!()
                    };
                    let owner = Arc::from(filter);
                    let weak = Arc::downgrade(&owner);
                    *self = Self::Reading {
                        ids,
                        _owner: owner,
                        next: None,
                    };
                    return Effect::Scan(weak, send);
                }
                Self::Reading { ids, next, .. } => match ids.try_recv() {
                    Ok(id) => return Effect::Found(id),
                    Err(TryRecvError::Disconnected) => {
                        *self = next.take().map_or(Self::Idle, Self::Queued);
                    }
                    Err(TryRecvError::Empty) => (),
                },
            },
        }
        Effect::None
    }
}

pub(super) fn scan(owner: Weak<Filter>, send: SyncSender<String>) {
    let mut path = "/api/session?limit=64".to_owned();
    let mut recent = VecDeque::with_capacity(32);
    let mut checkpoint = None;
    for page in 1usize.. {
        // Exhausting a page's quick retries is not end of history. Keep the
        // cursor until the service recovers or the peer or grant goes away.
        let delays = super::DELAYS.into_iter().chain(std::iter::repeat(2_000));
        let Some(list) = super::retry(delays, || {
            if owner.strong_count() == 0 || !account::current().is_some_and(account::Grant::current)
            {
                return Ok(None);
            }
            sigma::history(&path).map(Some).ok_or(())
        }) else {
            return;
        };
        let Some(filter) = owner.upgrade() else {
            return;
        };
        let Some(rows) = list["data"].as_array() else {
            return;
        };
        if rows.is_empty() {
            return;
        }
        for row in rows {
            if let Some(id) = row["id"].as_str()
                && super::valid(id)
                && filter.matches(id)
                && send.send(id.into()).is_err()
            {
                return;
            }
        }
        let Some(cursor) = list["cursor"]["next"]
            .as_str()
            .filter(|c| !c.is_empty() && c.len() <= 4096)
        else {
            return;
        };
        // Reject short loops before refetching a page. A checkpoint at
        // doubling intervals also catches longer cycles with bounded space.
        let mark = filter.seed.hash_one(cursor);
        if checkpoint == Some(mark) || recent.contains(&mark) {
            return;
        }
        if page.is_power_of_two() {
            checkpoint = Some(mark);
        }
        if recent.len() == 32 {
            recent.pop_front();
        }
        recent.push_back(mark);
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("cursor", cursor)
            .finish();
        path = format!("/api/session?limit=64&{query}");
    }
}
