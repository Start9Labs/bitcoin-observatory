# Contributing & agent guide

How to work in this repo, for humans and AI agents alike.

## Documentation

- `README.md` — what this is, how to run it, and its configuration
- `ARCHITECTURE.md` — how it's built: the wire contract between server and browser, the server's modules and files, the scene
- `AGENTS.md` — this file: setup, conventions, operating rules
- `web/FRONTEND.md` — the `web/` app's facts for the `start9-frontend` skill

`CLAUDE.md` imports this file. Each fact has one home: a change updates it there in the same change and deletes what it makes untrue.

## Prerequisites

- Node 24 and Rust 1.100
- Docker, to build the image
- For frontend work, a clone of [`start-technologies`](https://github.com/Start9Labs/start-technologies) as a sibling of this repo: `.claude/skills/start9-frontend` is a symlink into it and carries the house style for every Angular + Taiga UI component here. It dangles harmlessly without the sibling.

## Setup

```sh
npm ci --prefix scene
npm ci --prefix web
node mock/server.mjs              # the API from synthetic data, on :8088; --auth adds the login (password `bitcoin-ui`)
npm run dev --prefix scene        # the 3D scene alone, against the mock
npm start --prefix web            # the web app on :4201, proxying /api to a mock on :8101
cd server && cargo test && cargo run   # the server, configured by the BITCOIN_UI_* variables (README § Configuration)
docker build -t start9-bitcoin-ui .
```

`npm run shot` in `scene/` screenshots a page in headless Chromium; it needs the browser first: `PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install --only-shell chromium` there.

CI runs the type checks (`npm run check` in `scene/` and `web/`), `npm run format:check` in `web/`, and `cargo clippy` and `cargo test` in `server/` on every push and pull request.

## Branch, commit, release

- Default branch `master`; changes land by pull request, and signed commits are required.
- Commits: lowercase imperative one-liners.
- A push to `master` builds and pushes `ghcr.io/start9labs/start9-bitcoin-ui:latest`. Pushing a `v<version>` tag pushes `:<version>`, the image a platform's package pins, and attaches a tarball of the binary and web files for each architecture to a GitHub release. The version is `version` in `server/Cargo.toml`; CI refuses a tag that differs from it.

## Operating rules

- **The wire contract is `scene/src/api.ts` plus `ARCHITECTURE.md` § Wire contract.** A change to it lands with the server (`server/src/api.rs`), the mock (`mock/server.mjs`) and the browser in the same change.
- **Keep the server free of C dependencies and TLS.** The `Dockerfile` cross-compiles it with `rust-lld` and no C cross-toolchain, so a crate that builds C fails the aarch64 image.
- **Nothing in the application names a platform.** What differs between platforms arrives through an `BITCOIN_UI_*` variable; text that tells a user what to do on their platform comes from `BITCOIN_UI_PASSWORD_HELP` and `BITCOIN_UI_ADDRESS_LOOKUP_HELP`.
- **The scene is framework-free.** `scene/` knows nothing of Angular; the web app reaches it through `createScene` and the feed.
- **Stay light on the node.** Never ask for the verbose mempool or poll at the fast cadence with no page open; ARCHITECTURE § Server says what each call costs and why.
- **Fixtures are synthetic.** Never commit a capture from a real node: peer and address-book data names real people's machines.
- **Frontend: the `start9-frontend` skill is the standard, not neighbouring code.** Read it and `web/FRONTEND.md` before writing a component, and verify every Taiga API against the docs.
