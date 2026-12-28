//! The HTTP API and the built web app.

use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::Path as FsPath,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use axum::{
    Extension, Json, Router,
    body::{Body, Bytes},
    extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path, Query, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use futures_util::{Stream, StreamExt, stream};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::broadcast;
use tower_http::{
    compression::CompressionLayer,
    services::{ServeDir, ServeFile},
};

use crate::{
    address::Address,
    api::{Epochs, Network, Session},
    auth::{Auth, Refusal, cookie},
    detail,
    era::{self, EraError},
    frames::{Frame, GZIP_HEADER, KEEPALIVE, Trailer},
    indexer::{self, IndexerError},
    mempool, search,
    state::{App, LookupRefusal, now_ms},
};

const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const KEEPALIVE_EVERY: Duration = Duration::from_secs(15);
const LOGIN_BYTES: usize = 4096;

#[derive(Clone, Copy)]
struct TrustedProxy(Option<IpAddr>);

pub fn router(app: Arc<App>, web_dir: &FsPath, trusted_proxy: Option<IpAddr>) -> Router {
    let web = ServeDir::new(web_dir).fallback(ServeFile::new(web_dir.join("index.html")));
    let gated = Router::new()
        .route("/api/search", get(find))
        .route("/api/block/{height}", get(block))
        .route("/api/tx/{txid}", get(transaction))
        .route("/api/address/{address}", get(address))
        .route("/api/era/{era}", get(era_detail))
        .route("/api/mempool", get(mempool_detail))
        .route("/api/network/{network}", get(network))
        .route("/api/peer/{id}", get(peer))
        .route("/api/snapshot", get(snapshot))
        .route("/api/stream", get(stream))
        .route("/api/addrs.bin", get(addrs))
        .route("/api/addr/{index}", get(addr))
        .route("/api/chain/{file}", get(chunk))
        .route("/api/epochs", get(epochs))
        .route("/api", any(not_found))
        .route("/api/{*rest}", any(not_found))
        .layer(middleware::from_fn_with_state(app.clone(), require_session));
    let doors = if app.is_public() {
        Router::new()
            .route("/api/login", post(StatusCode::NO_CONTENT))
            .route("/api/logout", post(StatusCode::NO_CONTENT))
    } else {
        Router::new()
            .route(
                "/api/login",
                post(login).layer(DefaultBodyLimit::max(LOGIN_BYTES)),
            )
            .route("/api/logout", post(logout))
    };
    doors
        .route("/api/session", get(session))
        .route("/api/health", get(health))
        .merge(gated)
        .fallback_service(
            Router::new()
                .fallback_service(web)
                .layer(middleware::from_fn(cache_web)),
        )
        .layer(CompressionLayer::new())
        .layer(Extension(TrustedProxy(
            trusted_proxy.map(|ip| ip.to_canonical()),
        )))
        .with_state(app)
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" }))).into_response()
}

async fn require_session(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    if is_authenticated(&app, request.headers()) {
        next.run(request).await
    } else {
        refuse(StatusCode::UNAUTHORIZED, "unauthorized")
    }
}

fn is_authenticated(app: &App, headers: &HeaderMap) -> bool {
    app.auth
        .as_ref()
        .is_none_or(|auth| auth.is_authenticated(headers))
}

/// Only the configured proxy may supply a forwarded visitor address.
struct Visitor(IpAddr);

impl<S: Sync> FromRequestParts<S> for Visitor {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Infallible> {
        let connected = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.ip().to_canonical());
        let trusted = parts
            .extensions
            .get::<TrustedProxy>()
            .and_then(|proxy| proxy.0);
        let forwarded = connected
            .filter(|address| Some(*address) == trusted)
            .and_then(|_| forwarded_for(&parts.headers));
        Ok(Self(
            forwarded
                .or(connected)
                .unwrap_or(Ipv4Addr::UNSPECIFIED.into()),
        ))
    }
}

fn forwarded_for(headers: &HeaderMap) -> Option<IpAddr> {
    let value = headers.get_all("x-forwarded-for").iter().next_back()?;
    let address = value.to_str().ok()?.rsplit(',').next()?.trim();
    address
        .trim_matches(['[', ']'])
        .parse()
        .or_else(|_| address.parse().map(|address: SocketAddr| address.ip()))
        .ok()
}

fn lookup_refused(refusal: LookupRefusal) -> Response {
    let status = match refusal {
        LookupRefusal::Busy => StatusCode::SERVICE_UNAVAILABLE,
        LookupRefusal::RateLimited(_) => StatusCode::TOO_MANY_REQUESTS,
    };
    refuse_for(status, &refusal.to_string(), refusal.retry_after())
}

fn refuse_for(status: StatusCode, error: &str, retry_after: u64) -> Response {
    let mut response = refuse(status, error);
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, retry_after.into());
    response
}

fn refuse(status: StatusCode, error: &str) -> Response {
    (status, no_store(json!({ "error": error }))).into_response()
}

async fn session(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let password_set = app.auth.as_ref().is_some_and(Auth::password_set);
    let help = app.help.password.clone();
    no_store(Session {
        authenticated: is_authenticated(&app, &headers),
        password_set,
        password_help: help.filter(|_| !password_set && !app.is_public()),
        public: app.is_public(),
    })
}

#[derive(Deserialize)]
struct Login {
    password: String,
}

async fn login(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(login): Json<Login>,
) -> Response {
    let auth = app.auth.as_ref().expect("login handler is private-only");
    match auth.login(&login.password).await {
        Ok(session) => set_cookie(cookie(Some(&session), &headers)),
        Err(Refusal::Wrong) => refuse(StatusCode::UNAUTHORIZED, "wrong password"),
        Err(Refusal::Throttled) => refuse(StatusCode::TOO_MANY_REQUESTS, "too many attempts"),
    }
}

async fn logout(headers: HeaderMap) -> Response {
    set_cookie(cookie(None, &headers))
}

fn set_cookie(cookie: String) -> Response {
    (StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response()
}

async fn health(State(app): State<Arc<App>>) -> Response {
    no_store(app.snapshot.read().unwrap().status.clone())
}

#[derive(Deserialize)]
struct Find {
    #[serde(default)]
    q: String,
}

async fn find(
    State(app): State<Arc<App>>,
    Visitor(visitor): Visitor,
    Query(find): Query<Find>,
) -> Response {
    match search::search(&app, visitor, &find.q).await {
        Ok(answer) => no_store(answer),
        Err(refusal) => lookup_refused(refusal),
    }
}

fn no_store(body: impl serde::Serialize) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn binary(body: axum::body::Bytes, cache: &'static str) -> Response {
    let headers = [
        (header::CONTENT_TYPE, "application/octet-stream"),
        (header::CACHE_CONTROL, cache),
    ];
    (headers, body).into_response()
}

async fn snapshot(State(app): State<Arc<App>>) -> Response {
    let mut snapshot = app.snapshot.read().unwrap().clone();
    snapshot.at_ms = now_ms();
    no_store(snapshot)
}

async fn addrs(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let [plain, gzipped] = app.addrs.read().unwrap().packed().clone();
    let gzip = takes_gzip(&headers);
    let body = if gzip { gzipped } else { plain };
    encoded(binary(body, "no-cache"), gzip)
}

fn takes_gzip(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|accepted| accepted.to_str().ok())
        .flat_map(|accepted| accepted.split(','))
        .filter_map(|coding| {
            let (name, weight) = coding.split_once(';').unwrap_or((coding, "q=1"));
            let name = name.trim();
            let gzip = name.eq_ignore_ascii_case("gzip") || name.eq_ignore_ascii_case("x-gzip");
            if !gzip && !name.eq_ignore_ascii_case("identity") {
                return None;
            }
            let (parameter, value) = weight.trim().split_once('=')?;
            let quality: f32 = value.parse().ok()?;
            (parameter.eq_ignore_ascii_case("q") && quality > 0.0 && quality <= 1.0)
                .then_some((quality, gzip))
        })
        .max_by(|(a, gzip_a), (b, gzip_b)| a.total_cmp(b).then(gzip_a.cmp(gzip_b)))
        .is_some_and(|(_, gzip)| gzip)
}

/// Labels a response that is already in the encoding its client takes.
fn encoded(mut response: Response, gzip: bool) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    if gzip {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    }
    response
}

async fn addr(State(app): State<Arc<App>>, Path(index): Path<String>) -> Response {
    let detail = index
        .parse()
        .ok()
        .and_then(|index| app.addrs.read().unwrap().detail(index));
    match detail {
        Some(detail) => no_store(detail),
        None => not_found().await,
    }
}

async fn block(
    State(app): State<Arc<App>>,
    Visitor(visitor): Visitor,
    Path(height): Path<String>,
) -> Response {
    let Some(height) = search::parse_height(&height) else {
        return not_found().await;
    };
    match app.node_lookup(visitor, detail::block(&app, height)).await {
        Ok(lookup) => found(lookup).await,
        Err(refusal) => lookup_refused(refusal),
    }
}

async fn transaction(
    State(app): State<Arc<App>>,
    Visitor(visitor): Visitor,
    Path(txid): Path<String>,
) -> Response {
    if !search::is_hash(&txid) {
        return not_found().await;
    }
    let txid = txid.to_lowercase();
    match app
        .node_lookup(visitor, detail::transaction(&app, &txid))
        .await
    {
        Ok(lookup) => found(lookup).await,
        Err(refusal) => lookup_refused(refusal),
    }
}

async fn address(
    State(app): State<Arc<App>>,
    Visitor(visitor): Visitor,
    Path(address): Path<String>,
) -> Response {
    let address = Address::parse(&address).filter(|address| address.is_on(&app.chain_name()));
    let Some(address) = address else {
        return not_found().await;
    };
    match indexer::look_up(&app, visitor, &address).await {
        Err(IndexerError::Admission(refusal)) => lookup_refused(refusal),
        lookup => found(lookup.map(Some)).await,
    }
}

async fn mempool_detail(State(app): State<Arc<App>>) -> Response {
    let detail = mempool::detail(&app).await;
    found(detail.as_deref().map(Some)).await
}

async fn era_detail(State(app): State<Arc<App>>, Path(era): Path<String>) -> Response {
    let Ok(era) = era.parse() else {
        return not_found().await;
    };
    match era::detail(&app, era).await {
        Ok(detail) => no_store(&*detail),
        Err(EraError::NotBegun) => not_found().await,
        Err(e @ EraError::NotCached) => refuse(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()),
    }
}

async fn network(State(app): State<Arc<App>>, Path(network): Path<String>) -> Response {
    match Network::named(&network) {
        Some(network) => no_store(app.addrs.read().unwrap().network(network)),
        None => not_found().await,
    }
}

async fn found(lookup: Result<Option<impl serde::Serialize>, impl std::fmt::Display>) -> Response {
    match lookup {
        Ok(Some(detail)) => no_store(detail),
        Ok(None) => not_found().await,
        Err(e) => refuse(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()),
    }
}

async fn peer(State(app): State<Arc<App>>, Path(id): Path<String>) -> Response {
    let detail = id.parse().ok().and_then(|id: i64| {
        let peers = app.peers.read().unwrap();
        peers.iter().find(|detail| detail.peer.id == id).cloned()
    });
    match detail {
        Some(detail) => no_store(detail),
        None => not_found().await,
    }
}

async fn chunk(State(app): State<Arc<App>>, Path(file): Path<String>) -> Response {
    let chunk = file
        .strip_suffix(".bin")
        .and_then(|n| n.parse().ok())
        .and_then(|n| app.chain.read().unwrap().chunk(n));
    match chunk {
        Some((body, settled)) => binary(body, if settled { IMMUTABLE } else { "no-cache" }),
        None => not_found().await,
    }
}

async fn epochs(State(app): State<Arc<App>>) -> Response {
    no_store(Epochs {
        difficulty: app.chain.read().unwrap().epochs(),
    })
}

struct Watcher {
    app: Arc<App>,
    /// Whose limit in public mode the stream counts against.
    visitor: Option<IpAddr>,
    events: broadcast::Receiver<Arc<Frame>>,
    stop: tokio::sync::watch::Receiver<bool>,
    /// What a gzipped stream has sent so far.
    trailer: Option<Trailer>,
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.app.watchers.fetch_sub(1, Ordering::Relaxed);
        if let Some(visitor) = self.visitor {
            self.app.limits.close_stream(visitor);
        }
    }
}

async fn stream(
    State(app): State<Arc<App>>,
    Visitor(address): Visitor,
    headers: HeaderMap,
) -> Response {
    let visitor = app.is_public().then_some(address);
    if visitor.is_some_and(|visitor| !app.limits.open_stream(visitor)) {
        return refuse_for(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many pages are open. Close one, or try again in a minute.",
            60,
        );
    }
    let gzip = takes_gzip(&headers);
    let watcher = Watcher {
        visitor,
        events: app.events.subscribe(),
        stop: app.stop.subscribe(),
        trailer: gzip.then(Trailer::default),
        app,
    };
    watcher.app.watchers.fetch_add(1, Ordering::Relaxed);
    watcher.app.wake.notify_one();
    let header = gzip.then(|| Ok(Bytes::from_static(GZIP_HEADER)));
    let body = stream::iter(header).chain(frames(watcher));
    let response = (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
            // Tells nginx to pass each event on at once.
            (HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(body),
    );
    encoded(response.into_response(), gzip)
}

/// Ends when the client falls behind, so that it reconnects and reloads the snapshot.
fn frames(watcher: Watcher) -> impl Stream<Item = Result<Bytes, Infallible>> {
    stream::unfold(Some(watcher), |watcher| async {
        let mut watcher = watcher?;
        let frame = tokio::select! {
            _ = watcher.stop.wait_for(|stop| *stop) => None,
            event = tokio::time::timeout(KEEPALIVE_EVERY, watcher.events.recv()) => match event {
                Ok(event) => event.ok(),
                Err(_) => Some(Arc::new(KEEPALIVE.clone())),
            },
        };
        let Some(frame) = frame else {
            return Some((Ok(watcher.trailer.take()?.finish()), None));
        };
        let bytes = match &mut watcher.trailer {
            Some(trailer) => {
                trailer.add(&frame);
                frame.deflated.clone()
            }
            None => frame.plain.clone(),
        };
        Some((Ok(bytes), Some(watcher)))
    })
}

async fn cache_web(request: Request, next: Next) -> Response {
    let hashed = is_hashed(request.uri().path());
    let mut response = next.run(request).await;
    let status = response.status();
    let headers = response.headers_mut();
    let html = headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|kind| kind.as_bytes().starts_with(b"text/html"));
    if html {
        // An image build can give every version's index.html one modification time.
        headers.remove(header::LAST_MODIFIED);
    }
    let immutable = hashed && !html && (status.is_success() || status == StatusCode::NOT_MODIFIED);
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if immutable { IMMUTABLE } else { "no-cache" }),
    );
    response
}

/// The build's output hashing: `main-5XHWQ2KD.js`, `chunk-B9nra8Jt.js`. A hash without a capital
/// letter reads as a word, and its file is merely revalidated.
fn is_hashed(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default().as_bytes();
    let stem = name.split(|b| *b == b'.').next().unwrap_or_default();
    stem.len() < name.len()
        && stem.split_last_chunk::<8>().is_some_and(|(before, hash)| {
            before.last() == Some(&b'-')
                && hash.iter().any(u8::is_ascii_uppercase)
                && hash
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_configured_proxy_supplies_visitor_addresses() {
        let proxy: IpAddr = "192.0.2.10".parse().unwrap();
        let client: IpAddr = "198.51.100.10".parse().unwrap();
        let forwarded: IpAddr = "198.51.100.11".parse().unwrap();
        for (peer, trusted, expected) in [
            (proxy, Some(proxy), forwarded),
            (client, Some(proxy), client),
            (proxy, None, proxy),
        ] {
            let request = axum::http::Request::builder()
                .extension(ConnectInfo(SocketAddr::new(peer, 8080)))
                .extension(TrustedProxy(trusted))
                .header("x-forwarded-for", forwarded.to_string())
                .body(Body::empty())
                .unwrap();
            let (mut parts, _) = request.into_parts();
            let Visitor(address) = Visitor::from_request_parts(&mut parts, &()).await.unwrap();
            assert_eq!(address, expected);
        }
    }
}
