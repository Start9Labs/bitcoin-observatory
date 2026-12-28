//! Address lookup: a client of Fulcrum, over the Electrum protocol, and what it makes of an address.

use std::{
    fmt, io,
    sync::{Arc, Mutex as SyncMutex, atomic::Ordering},
    time::Duration,
};

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json, value::RawValue};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    sync::{Mutex, Semaphore},
    time::{Instant, timeout},
};

use crate::{
    address::Address,
    api::*,
    limits,
    state::{App, BUSY, Busy},
};

/// For a connection, a greeting or a ping.
const PROMPT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
/// For all of one address.
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 30 });
/// Lookups running or waiting, each commonly a second or less.
const LOOKUPS: usize = 5;
/// About 150,000 transactions.
const MAX_ANSWER: u64 = 16 << 20;
const MAX_HISTORY: usize = 500;
const MAX_HEIGHTS: usize = 5000;
/// Long enough for a search and the detail that follows it to be one lookup.
const KEPT: Duration = Duration::from_secs(10);
const CHECK: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 15 });
const PING: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq)]
pub enum IndexerError {
    /// With how to turn address lookup on, where the server was told.
    Off(Option<String>),
    Unreachable,
    Slow,
    TooMuchHistory,
    Refused(String),
    /// Too many lookups are waiting already.
    Busy,
}

impl fmt::Display for IndexerError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(match self {
            Self::Off(None) => "Address lookup is off.",
            Self::Off(Some(help)) => return write!(f, "Address lookup is off. {help}"),
            Self::Unreachable => "Fulcrum cannot be reached. It may still be starting or syncing.",
            Self::Busy => BUSY,
            Self::Slow => "Fulcrum took too long to answer.",
            Self::TooMuchHistory => "This address has too much history to look up.",
            Self::Refused(message) => return write!(f, "Fulcrum could not answer: {message}"),
        })
    }
}

type IndexerResult<T> = Result<T, IndexerError>;

#[derive(Deserialize)]
struct Reply<'a> {
    #[serde(default)]
    id: Value,
    #[serde(default, borrow)]
    result: Option<&'a RawValue>,
    #[serde(default)]
    error: Option<ReplyError>,
}

#[derive(Deserialize)]
struct ReplyError {
    message: String,
}

#[derive(Deserialize)]
struct Balance {
    confirmed: u64,
    unconfirmed: i64,
}

#[derive(Deserialize)]
struct HistoryItem {
    tx_hash: String,
    /// 0 or -1 in the mempool.
    height: i64,
}

#[derive(Deserialize)]
struct FirstUse {
    /// 0 in the mempool.
    height: i64,
}

struct Connection {
    stream: BufReader<TcpStream>,
    requests: u64,
    /// Set once the stream can carry no further call.
    broken: bool,
}

impl Connection {
    /// The connection, and the name the server gives itself.
    async fn greet(stream: TcpStream) -> IndexerResult<(Self, String)> {
        let mut connection = Self {
            stream: BufReader::new(stream),
            requests: 0,
            broken: false,
        };
        let (name, _): (String, String) = connection
            .call("server.version", json!(["bitcoin-observatory", "1.4"]))
            .await?;
        Ok((connection, name))
    }

    async fn call<T: DeserializeOwned>(&mut self, method: &str, params: Value) -> IndexerResult<T> {
        self.requests += 1;
        let id = self.requests;
        let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let answer = self
            .exchange(id, format!("{request}\n"))
            .await
            .map_err(|e| {
                self.broken = true;
                match e.kind() {
                    io::ErrorKind::FileTooLarge => IndexerError::TooMuchHistory,
                    _ => IndexerError::Unreachable,
                }
            })?;
        let unexpected =
            |e: serde_json::Error| IndexerError::Refused(format!("unexpected answer, {e}"));
        let reply: Reply = serde_json::from_slice(&answer).map_err(unexpected)?;
        match reply.error {
            Some(error) => Err(IndexerError::Refused(error.message)),
            None => {
                serde_json::from_str(reply.result.map_or("null", RawValue::get)).map_err(unexpected)
            }
        }
    }

    async fn look_up(&mut self, script_hash: &str) -> IndexerResult<(Balance, Vec<HistoryItem>)> {
        let script = json!([script_hash]);
        let history: Vec<HistoryItem> = self
            .call("blockchain.scripthash.get_history", script.clone())
            .await?;
        // Past its limit Fulcrum answers with an empty history, not an error.
        if !history.iter().any(|item| item.height > 0) {
            let first_use: Option<FirstUse> = self
                .call("blockchain.scripthash.get_first_use", script.clone())
                .await?;
            if first_use.is_some_and(|first_use| first_use.height > 0) {
                return Err(IndexerError::TooMuchHistory);
            }
        }
        let balance = self
            .call("blockchain.scripthash.get_balance", script)
            .await?;
        Ok((balance, history))
    }

    async fn exchange(&mut self, id: u64, request: String) -> io::Result<Vec<u8>> {
        self.stream.write_all(request.as_bytes()).await?;
        loop {
            let mut line = vec![];
            let mut limited = (&mut self.stream).take(MAX_ANSWER);
            limited.read_until(b'\n', &mut line).await?;
            if line.last() != Some(&b'\n') {
                return Err(if line.len() as u64 == MAX_ANSWER {
                    io::ErrorKind::FileTooLarge.into()
                } else {
                    io::ErrorKind::UnexpectedEof.into()
                });
            }
            // A notification carries no id.
            if serde_json::from_slice::<Reply>(&line)?.id == id {
                return Ok(line);
            }
        }
    }
}

pub struct Indexer {
    server: String,
    connection: Mutex<Option<Connection>>,
    room: Semaphore,
    latest: SyncMutex<Option<(Instant, AddressDetail)>>,
}

impl Indexer {
    pub fn new(server: String) -> Self {
        Self {
            server,
            connection: Mutex::new(None),
            room: Semaphore::new(LOOKUPS),
            latest: SyncMutex::new(None),
        }
    }

    #[cfg(test)]
    pub fn forget(&self) {
        *self.latest.lock().unwrap() = None;
    }

    fn kept(&self, address: &Address) -> Option<AddressDetail> {
        let latest = self.latest.lock().unwrap();
        latest
            .as_ref()
            .filter(|(at, detail)| detail.address == address.text && at.elapsed() < KEPT)
            .map(|(_, detail)| detail.clone())
    }

    /// A connection that has just answered: the one in `slot`, or else a new one.
    async fn connect(&self, app: &App, slot: &mut Option<Connection>) -> IndexerResult<Connection> {
        if let Some(mut connection) = slot.take() {
            // Fulcrum closes a connection left idle.
            let ping = connection.call::<Value>("server.ping", json!([]));
            if timeout(PROMPT, ping).await.is_ok() && !connection.broken {
                return Ok(connection);
            }
        }
        let greeted = timeout(PROMPT, async {
            Connection::greet(TcpStream::connect(&self.server).await.ok()?)
                .await
                .ok()
        });
        let (connection, name) = greeted.await.ok().flatten().unzip();
        app.set_indexer(name);
        connection.ok_or(IndexerError::Unreachable)
    }

    async fn look_up(&self, app: &App, address: &Address) -> IndexerResult<AddressDetail> {
        let mut slot = self.connection.lock().await;
        if let Some(detail) = self.kept(address) {
            return Ok(detail);
        }
        // Out of the slot while in use, so that a lookup cut short takes it along.
        let mut connection = self.connect(app, &mut slot).await?;
        let script_hash = address.script_hash();
        let found = timeout(LOOKUP_TIMEOUT, connection.look_up(&script_hash))
            .await
            .map_err(|_| IndexerError::Slow)?;
        if !connection.broken {
            *slot = Some(connection);
        }
        let (balance, history) = found?;
        let detail = detail(app, address, balance, history);
        *self.latest.lock().unwrap() = Some((Instant::now(), detail.clone()));
        Ok(detail)
    }
}

fn detail(
    app: &App,
    address: &Address,
    balance: Balance,
    mut history: Vec<HistoryItem>,
) -> AddressDetail {
    history.reverse();
    history.sort_by_key(|item| (item.height > 0, std::cmp::Reverse(item.height)));
    let mut heights: Vec<u32> = history
        .iter()
        .filter(|item| item.height > 0)
        .map(|item| item.height as u32)
        .collect();
    heights.dedup();
    heights.truncate(MAX_HEIGHTS);
    heights.reverse();
    let chain = app.chain.read().unwrap();
    AddressDetail {
        address: address.text.clone(),
        r#type: address.kind,
        balance: balance.confirmed,
        unconfirmed: balance.unconfirmed,
        tx_count: history.len(),
        heights,
        history: history
            .into_iter()
            .take(MAX_HISTORY)
            .map(|item| {
                let height = (item.height > 0).then_some(item.height as u32);
                AddressTx {
                    txid: item.tx_hash,
                    height,
                    time: height.and_then(|height| chain.time_at(height)),
                }
            })
            .collect(),
    }
}

/// What a lookup costs a visitor of public mode: nothing where Fulcrum is not asked.
pub fn cost(app: &App, address: &Address) -> Duration {
    match &app.indexer {
        Some(indexer) if indexer.kept(address).is_none() => limits::ADDRESS_LOOKUP,
        _ => Duration::ZERO,
    }
}

pub async fn look_up(app: &App, address: &Address) -> IndexerResult<AddressDetail> {
    let indexer = app
        .indexer
        .as_ref()
        .ok_or_else(|| IndexerError::Off(app.help.address_lookup.clone()))?;
    if let Some(detail) = indexer.kept(address) {
        return Ok(detail);
    }
    // Takes its turn without holding up the node's lookups for as long as Fulcrum needs.
    app.paced(async {})
        .await
        .map_err(|Busy| IndexerError::Busy)?;
    let _place = indexer.room.try_acquire().map_err(|_| IndexerError::Busy)?;
    indexer.look_up(app, address).await
}

/// Keeps `Snapshot::indexer` true while someone is watching.
pub async fn follow(app: Arc<App>) {
    let Some(indexer) = &app.indexer else { return };
    let mut checked: Option<Instant> = None;
    loop {
        let reachable = app.snapshot.read().unwrap().indexer.is_some();
        let due = checked.is_none_or(|at| {
            app.watchers.load(Ordering::Relaxed) > 0 && (!reachable || at.elapsed() >= PING)
        });
        if due && let Ok(mut slot) = indexer.connection.try_lock() {
            *slot = indexer.connect(&app, &mut slot).await.ok();
            checked = Some(Instant::now());
        }
        tokio::time::sleep(CHECK).await;
    }
}
