# FRONTEND.md — Start9 Bitcoin UI

Facts the `start9-frontend` skill needs about the Start9 Bitcoin UI web app. The wire contract is in
[`../ARCHITECTURE.md`](../ARCHITECTURE.md).

## Workspace

- `npm ci` here and in `../scene`, then `npm run build` writes `dist/bitcoin-ui/browser/`. The
  build compiles `../scene/src`, whose `three` resolves from `../scene/node_modules`.
- `npm start` serves `127.0.0.1:4201` and proxies `/api` to the mock,
  `node ../mock/server.mjs --port 8101`; add `--auth` for a login
  (password `bitcoin-ui`).
- Icons are the asset copy.

## Change detection

Zoneless.

## Theme

Dark, `provideTaiga({ mode: 'dark' })`. Tokens, the `glass` appearance and the `g-*` utilities are
in `src/styles.scss`. The accent and the network colours come from
`@bitcoin-ui/scene/contract`, never from the sheet. Fonts are bundled: the app makes no request
to another origin.

## i18n

None; strings are English literals.

## Backend

Same-origin `/api`, through the functions of `@bitcoin-ui/scene/feed` alone.

- `AuthService` holds the `Session`. The dashboard's route matches when it is authenticated, as
  everyone is in public mode. Otherwise the login page answers any path and leaves it in the URL, so
  that the login goes on to a link; logging out goes back to `/`. Every login or logout re-runs the match.
- A `resource` over a lookup goes through `AuthService.guard`, pairs with `retryRefused` to wait out
  a `429` or a `503` with `Retry-After`, and shows its error through the `refusal` pipe. A periodic
  reload calls `refresh`.
- `FeedService` owns the one feed, exposes its state as signals and hands the feed itself to the
  scene. The dashboard page provides it, so it opens after login and closes on logout.
  Anything that needs the chain's history asks its `backfill` or `eraWait` first, and shows
  `label[appChainProgress]` while that is still being read; `verifying` is the node's own sync,
  which the chain in the picture waits for after that.
- `SelectionService`, provided beside it, holds the open card and the ones it was reached through:
  `select` opens a card afresh, `follow` opens one from inside another, `back` returns. The `Scene`
  directive turns its `pick` into calls on the scene; nothing else calls `focus` or `home`.
- `MinedService` follows each open transaction it has seen in the mempool, those `back` returns to
  included, and reads them once a block while the node has its transaction index. When one gets a
  confirmation, it puts "Mined" in the tab's title and plays `minedSound`, once for each block, unless
  `localStorage` says it is muted or the browser still blocks sound. `MinedWatch` makes those
  decisions. In the mock, a transaction whose id starts with 0 is mined two blocks after it is first
  opened.

## Shared libraries

`@bitcoin-ui/scene` is the scene library and pulls in `three`, so only a dynamic import may name
it. Types, constants and the feed client come from `@bitcoin-ui/scene/api`, `/contract` and
`/feed`.

## Verify

`npm run check` (types, and the tests of `MinedWatch`), `npm run format:check`, `npm run build`.

## Rules

- The app's `mobile` breakpoint is 960px, set by `TUI_MEDIA`: below it the two rails leave no room
  for the scene.
- Cinema mode (`?cinema=1`) and the open transaction or Bitcoin address (`/tx/<id>`,
  `/address/<address>`) live in the URL. Only the path segments select a card.
  Which panels are open lives in `localStorage`.
- A page-wide key handler ignores a press for which `isTyping` is true.
- The page must work with no scene: `Scene.failed` switches it to a two-column dashboard.
