//! What the tasks share: the current state, the event stream, and the node's tip.

use std::{
    fmt,
    fs::File,
    io::{self, Write},
    net::IpAddr,
    path::Path,
    sync::{Arc, RwLock, atomic::AtomicUsize},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use tokio::{
    sync::{Mutex, Notify, Semaphore, broadcast, watch},
    time::Instant,
};

use crate::{
    addrs::AddrBook,
    api::*,
    auth::Auth,
    chain::ChainCache,
    detail::BlockContents,
    frames::Frame,
    indexer::Indexer,
    limits::{self, Limits},
    mempool::MempoolReport,
    rpc::Rpc,
};

const LOOKUP_INTERVAL: Duration = Duration::from_millis(100);
/// Lookups running or waiting: two seconds' worth of intervals, and as long again or so for the
/// lookups themselves.
const LOOKUPS: usize = 20;

#[derive(Clone, Debug, PartialEq)]
pub enum LookupRefusal {
    Busy,
    RateLimited(Duration),
}

impl LookupRefusal {
    pub fn retry_after(&self) -> u64 {
        match self {
            Self::Busy => 3,
            Self::RateLimited(wait) => wait.as_secs() + u64::from(wait.subsec_nanos() != 0),
        }
    }
}

impl fmt::Display for LookupRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => f.write_str("The server is busy. Try again shortly."),
            Self::RateLimited(_) => {
                let wait = self.retry_after();
                let unit = if wait == 1 { "second" } else { "seconds" };
                write!(f, "Too many lookups. Try again in {wait} {unit}.")
            }
        }
    }
}

/// How far the node has validated. `hash` is its best block, which a loaded
/// UTXO snapshot puts above `height`.
#[derive(Clone, PartialEq)]
pub struct Tip {
    pub hash: String,
    pub height: u32,
}

/// What whoever set the server up wants its users told.
#[derive(Default)]
pub struct Help {
    /// How to set a password.
    pub password: Option<String>,
    /// How to turn address lookup on.
    pub address_lookup: Option<String>,
}

pub struct App {
    pub help: Help,
    /// `None` in public mode.
    pub auth: Option<Auth>,
    pub limits: Limits,
    pub rpc: Rpc,
    /// `None` while address lookup is off.
    pub indexer: Option<Indexer>,
    /// When the next lookup may ask the node.
    lookup_turn: Mutex<Instant>,
    pub lookup_room: Semaphore,
    pub block_contents: BlockContents,
    pub mempool_report: MempoolReport,
    /// Held while an era is counted, so that everyone waiting shares it.
    pub era_build: Mutex<()>,
    pub peers: RwLock<Vec<PeerDetail>>,
    pub snapshot: RwLock<Snapshot>,
    pub addrs: RwLock<AddrBook>,
    pub chain: RwLock<ChainCache>,
    pub events: broadcast::Sender<Arc<Frame>>,
    /// Open streams.
    pub watchers: AtomicUsize,
    /// Signalled when a stream opens.
    pub wake: Notify,
    /// `None` while the node cannot be used.
    pub tip: watch::Sender<Option<Tip>>,
    pub stop: watch::Sender<bool>,
}

impl App {
    pub fn new(
        help: Help,
        auth: Option<Auth>,
        rpc: Rpc,
        indexer: Option<Indexer>,
        history: History,
        chain: ChainCache,
    ) -> Self {
        Self {
            help,
            auth,
            limits: Limits::default(),
            rpc,
            indexer,
            lookup_turn: Mutex::new(Instant::now()),
            lookup_room: Semaphore::new(LOOKUPS),
            block_contents: BlockContents::default(),
            mempool_report: MempoolReport::default(),
            era_build: Mutex::default(),
            peers: RwLock::default(),
            snapshot: RwLock::new(Snapshot {
                at_ms: 0,
                status: StatusEvent {
                    status: Status::Connecting,
                    status_message: Some("Connecting to Bitcoin".into()),
                },
                node: None,
                chain: None,
                mempool: None,
                network: None,
                traffic: None,
                peers: vec![],
                blocks: vec![],
                indexer: None,
                history,
                addrs: AddrsState::default(),
                chain_cache: chain.state(),
            }),
            addrs: RwLock::default(),
            chain: RwLock::new(chain),
            events: broadcast::channel(256).0,
            watchers: AtomicUsize::new(0),
            wake: Notify::new(),
            tip: watch::channel(None).0,
            stop: watch::channel(false).0,
        }
    }

    pub fn is_public(&self) -> bool {
        self.auth.is_none()
    }

    pub fn charge(&self, visitor: IpAddr, cost: Duration) -> Result<(), LookupRefusal> {
        if self.is_public() {
            self.limits
                .spend(visitor, cost)
                .map_err(LookupRefusal::RateLimited)?;
        }
        Ok(())
    }

    pub async fn node_lookup<T>(
        &self,
        visitor: IpAddr,
        lookup: impl Future<Output = T>,
    ) -> Result<T, LookupRefusal> {
        self.charge(visitor, limits::LOOKUP)?;
        self.paced(lookup).await
    }

    /// Runs a client's lookup alone and no sooner than `LOOKUP_INTERVAL` after the last.
    pub async fn paced<T>(&self, lookup: impl Future<Output = T>) -> Result<T, LookupRefusal> {
        let _place = self
            .lookup_room
            .try_acquire()
            .map_err(|_| LookupRefusal::Busy)?;
        let mut turn = self.lookup_turn.lock().await;
        tokio::time::sleep_until(*turn).await;
        // Set before as well, since a client that hangs up cancels the lookup.
        *turn = Instant::now() + LOOKUP_INTERVAL;
        let found = lookup.await;
        *turn = Instant::now() + LOOKUP_INTERVAL;
        Ok(found)
    }

    /// The node's chain, as `getblockchaininfo` names it.
    pub fn chain_name(&self) -> String {
        let snapshot = self.snapshot.read().unwrap();
        let chain = snapshot.chain.as_ref();
        chain.map_or("main".into(), |chain| chain.chain.clone())
    }

    /// Records Fulcrum's name for itself, `None` while it cannot be reached.
    pub fn set_indexer(&self, name: Option<String>) {
        let mut snapshot = self.snapshot.write().unwrap();
        if snapshot.indexer != name {
            self.emit("indexer", &name);
            snapshot.indexer = name;
        }
    }

    pub fn emit(&self, name: &str, payload: &impl Serialize) {
        if self.events.receiver_count() > 0 {
            let json = serde_json::to_string(payload).unwrap();
            let _ = self.events.send(Arc::new(Frame::event(name, &json)));
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

pub fn now_s() -> u64 {
    now_ms() / 1000
}

pub fn load_history(path: &Path) -> History {
    let mut history: History = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    if !history.is_consistent() {
        return History::default();
    }
    history.trim(now_s());
    history
}

/// Replaces `path` so that a crash leaves either the old contents or the new.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let staged = path.with_extension("tmp");
    let mut file = File::create(&staged)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(&staged, path)?;
    File::open(path.parent().unwrap())?.sync_all()
}
