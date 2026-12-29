mod address;
mod addrs;
mod api;
mod auth;
mod chain;
mod detail;
mod era;
mod frames;
mod http;
mod indexer;
mod limits;
mod mempool;
mod node;
mod poller;
mod rpc;
mod search;
mod state;
#[cfg(test)]
mod tests;

use std::{
    env,
    error::Error,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::http::Uri;
use rpc::Credentials;
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};

fn var(name: &str, default: &str) -> String {
    env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or(default.into())
}

fn parse_public(value: &str) -> Result<bool, &'static str> {
    match value {
        "true" => Ok(true),
        "" | "false" => Ok(false),
        _ => Err("BITCOIN_UI_PUBLIC must be true or false"),
    }
}

fn main() {
    let result = match env::args().nth(1).as_deref() {
        None => serve(),
        Some("hash-password") => print_password_hash(),
        Some(other) => Err(format!("unknown command: {other}").into()),
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

fn print_password_hash() -> Result<(), Box<dyn Error>> {
    let password = match env::var("BITCOIN_UI_PASSWORD") {
        Err(env::VarError::NotPresent) => std::io::stdin()
            .lines()
            .next()
            .transpose()?
            .unwrap_or_default(),
        password => password?,
    };
    if password.is_empty() {
        return Err("the password is empty".into());
    }
    println!(
        "{}",
        auth::hash_password(&password).map_err(|e| e.to_string())?
    );
    Ok(())
}

#[tokio::main(worker_threads = 2)]
async fn serve() -> Result<(), Box<dyn Error>> {
    let data_dir = PathBuf::from(var("BITCOIN_UI_DATA_DIR", "/data"));
    let history_file = data_dir.join("history.json");
    let url = match var("BITCOIN_UI_RPC_URL", "").as_str() {
        "" => None,
        url => Some(
            url.parse()
                .ok()
                .filter(|url: &Uri| url.scheme_str() == Some("http"))
                .ok_or("BITCOIN_UI_RPC_URL must be an address such as http://bitcoin:8332")?,
        ),
    };
    let credentials = match (
        var("BITCOIN_UI_RPC_COOKIE_FILE", ""),
        var("BITCOIN_UI_RPC_USER", ""),
    ) {
        (file, _) if !file.is_empty() => Credentials::CookieFile(file.into()),
        (_, user) if !user.is_empty() => {
            Credentials::Fixed(format!("{user}:{}", var("BITCOIN_UI_RPC_PASSWORD", "")))
        }
        _ => Credentials::Missing,
    };
    let rpc = rpc::Rpc::new(url, credentials);

    let (store, cache) = chain::Store::open(&data_dir.join("chain"))
        .map_err(|e| format!("BITCOIN_UI_DATA_DIR {}: {e}", data_dir.display()))?;
    let auth = if parse_public(&var("BITCOIN_UI_PUBLIC", ""))? {
        eprintln!("public mode: no login");
        None
    } else {
        Some(auth::Auth::new(
            &var("BITCOIN_UI_PASSWORD_HASH", ""),
            &var("BITCOIN_UI_PASSWORD", ""),
            &data_dir.join("session.key"),
        )?)
    };
    let help = |name| Some(var(name, "")).filter(|text| !text.is_empty());
    let help = state::Help {
        password: help("BITCOIN_UI_PASSWORD_HELP"),
        address_lookup: help("BITCOIN_UI_ADDRESS_LOOKUP_HELP"),
    };
    let indexer = match var("BITCOIN_UI_ELECTRUM_ADDR", "") {
        server if server.is_empty() => None,
        server => Some(indexer::Indexer::new(server)),
    };
    let history = state::load_history(&history_file);
    let app = Arc::new(state::App::new(help, auth, rpc, indexer, history, cache));
    let trusted_proxy = match var("BITCOIN_UI_TRUSTED_PROXY", "").as_str() {
        "" => None,
        address => Some(
            address
                .parse::<IpAddr>()
                .map_err(|_| "BITCOIN_UI_TRUSTED_PROXY must be an IP address")?,
        ),
    };
    let listener = TcpListener::bind(var("BITCOIN_UI_LISTEN", "[::]:8080")).await?;
    eprintln!("listening on {}", listener.local_addr()?);

    tokio::spawn(chain::follow(app.clone(), store));
    tokio::spawn(addrs::follow(app.clone()));
    tokio::spawn(indexer::follow(app.clone()));
    tokio::spawn(poller::Poller::new(app.clone(), history_file.clone()).run());

    let router = http::router(
        app.clone(),
        &PathBuf::from(var("BITCOIN_UI_WEB_DIR", "/web")),
        trusted_proxy,
    );
    let mut stopping = app.stop.subscribe();
    let server = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = stopping.wait_for(|stop| *stop).await;
    });
    let server = tokio::spawn(server.into_future());

    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        _ = terminate.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    app.stop.send_replace(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), server).await;
    poller::save_history(&app, &history_file);
    Ok(())
}
