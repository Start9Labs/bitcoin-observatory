# Start9 Bitcoin UI

A live view of your own Bitcoin node: a dashboard of its sync, peers, traffic, mempool and newest blocks, and a 3D scene of the network it knows and the whole chain it holds. Click a network, a halving era, a peer, a block or the mempool to see it in detail, or search for a block, transaction, peer or address.

It reads one Bitcoin node over JSON-RPC and never writes to it: it cannot change the node's settings, spend from its wallets or send anything through it. With [Fulcrum](https://github.com/cculianu/Fulcrum) beside the node, it also looks up Bitcoin addresses.

It is one static binary and a folder of web files, published as the image `ghcr.io/start9labs/start9-bitcoin-ui` for x86_64 and aarch64. Each release also carries both as a tarball.

- **StartOS:** [start9-bitcoin-ui-startos](https://github.com/Start9Labs/start9-bitcoin-ui-startos)

## Run

```sh
docker run -d --name bitcoin-ui -p 8080:8080 -v bitcoin-ui:/data \
  -e BITCOIN_UI_RPC_URL=http://bitcoin:8332 \
  -e BITCOIN_UI_RPC_USER=bitcoin-ui -e BITCOIN_UI_RPC_PASSWORD=… \
  -e BITCOIN_UI_PASSWORD='a long password' \
  ghcr.io/start9labs/start9-bitcoin-ui:latest
```

Open `http://127.0.0.1:8080` and log in with the password. The server speaks plain HTTP: put a reverse proxy in front of it for HTTPS, and have it forward `X-Forwarded-Proto`. Everything it keeps is in `/data`, which the user the container runs as must be able to write. Losing it costs the last day of charted history and signs everyone out; the rest is read again from the node.

The node needs `server=1`. A pruned node works; block and transaction details then cover what the node still has, and a confirmed transaction is found by id only with `txindex=1`. The first time it connects, the server reads every block's header from the node to draw the chain, which takes a while and goes easy on the node.

## Links

`/tx/<transaction id>` and `/address/<address>` open the page on that transaction or address, after the login if one is needed. These are the paths wallets use for a block explorer, so with the page's address set as the block explorer in a wallet such as Sparrow, its transactions open here.

## Configuration

| Variable | Meaning | Default |
| --- | --- | --- |
| `BITCOIN_UI_RPC_URL` | The node's JSON-RPC address, plain `http://`, such as `http://bitcoin:8332` | none: the page waits for a node |
| `BITCOIN_UI_RPC_COOKIE_FILE` | Path to the node's RPC cookie file, read again whenever the node refuses it | |
| `BITCOIN_UI_RPC_USER`, `BITCOIN_UI_RPC_PASSWORD` | RPC credentials, used when no cookie file is given | |
| `BITCOIN_UI_PASSWORD_HASH` | The login password as an Argon2id hash, as `bitcoin-ui hash-password` prints it | |
| `BITCOIN_UI_PASSWORD` | The login password itself, hashed as the server starts; ignored when `BITCOIN_UI_PASSWORD_HASH` is set | |
| `BITCOIN_UI_ELECTRUM_ADDR` | Fulcrum's Electrum port for address lookup, as `host:port`, plaintext TCP | off |
| `BITCOIN_UI_PUBLIC` | `true` turns on public mode: no login, and lookups and streams limited per visitor. `false`, empty or unset keeps it off, and any other text stops the server from starting | `false` |
| `BITCOIN_UI_TRUSTED_PROXY` | IP address of the reverse proxy allowed to supply `X-Forwarded-For` for public-mode limits | use the connection address |
| `BITCOIN_UI_LISTEN` | Address and port to serve on | `[::]:8080` |
| `BITCOIN_UI_DATA_DIR` | Where the server keeps its files | `/data` |
| `BITCOIN_UI_WEB_DIR` | The built web app | `/web` |
| `BITCOIN_UI_PASSWORD_HELP` | Shown on the login page while no password is set: how to set one on this platform | |
| `BITCOIN_UI_ADDRESS_LOOKUP_HELP` | Shown when an address is searched for with address lookup off: how to turn it on | |
| `BITCOIN_UI_DEBUG` | Any value logs how long the heavier node calls take | |

With neither password variable set and public mode off, nobody can log in.

Public mode shows anyone who can reach the page everything you see yourself: the node's version, uptime and the addresses it advertises, its mempool, and its peers with their addresses. If you serve it through a proxy, set `BITCOIN_UI_TRUSTED_PROXY` to that proxy's source IP as seen by the server. The proxy must replace `X-Forwarded-For` with the visitor's address or append the address it saw. Without a trusted forwarded address, requests through the proxy share its limit.

## Develop

See [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
