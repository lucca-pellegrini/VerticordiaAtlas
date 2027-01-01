# Verticordia Atlas

[![Built with Bun](https://img.shields.io/badge/Bun-1.4.4-ff2e97.svg?logo=bun)](https://bun.sh/)
[![Built with MapLibre](https://img.shields.io/badge/MapLibre-5.24.0-285daa.svg?logo=MapLibre)](https://maplibre.org/)
[![Built with Sharp](https://img.shields.io/badge/Sharp-0.35.5-009900.svg?logo=sharp)](https://sharp.pixelplumbing.com/)
[![Built with Marked](https://img.shields.io/badge/Marked-18.1.1-blue.svg?logo=Markdown)](https://marked.js.org/)
[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-663366.svg?logo=GNU)](LICENSE)

Interactive game maps that work offline, keep your progress on your own device,
and do not hold the basics hostage behind a paywall.

<a href="https://atlas.verticordia.com:11680/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/screenshots/wide-1-games-dark.jpg">
    <img alt="The games: one card for each map" src="public/screenshots/wide-1-games.jpg">
  </picture>
</a>

<a href="https://atlas.verticordia.com:11680/maps/elden-ring/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/screenshots/wide-2-map-dark.jpg">
    <img alt="Interactive map viewer and tracker" src="public/screenshots/wide-2-map.jpg">
  </picture>
</a>

---

## Why Atlas?

Finishing a game properly means keeping track of hundreds of collectibles, and
interactive maps that help with that tend to cap how much you can mark unless
you subscribe, and to need a connection at exactly the moments you do not have
one.

Verticordia Atlas is built as an answer to that: the whole map, progress
without a limit, and nothing locked away that a printed page and a pencil would
have given you for free.

## What It Does

Atlas shows interactive game maps and remembers everything you have found. It
is local-first: all progress, custom markers, notes, freehand drawings,
category filters, and camera positions are saved directly to your browser's
IndexedDB. Entire map pyramids can be kept offline as single streaming `.vaop`
packs served by the Service Worker without an active internet connection.

You can maintain separate profiles for different playthroughs without
artificial limits, and export or import your progress as plain JSON whenever
you wish. Custom markers with markdown notes, freehand pen and highlighter
strokes, and polygon selection tools let you plan routes and update
collectibles in bulk. A built-in completion statistics dashboard breaks down
progress per map and category, exports summaries to CSV or clipboard, and
identifies stale or deleted markers across game updates.

An account is strictly optional. Progress can be synchronized between devices
in the background using interchangeable sign-in methods—Email/Username +
Argon2id password, Google OIDC (`id_token`), or an anonymous 128-bit Base32
secret key with checksum—over WebSockets. The browser client has zero npm
runtime dependencies: third-party client libraries (`maplibre-gl`, `marked`,
`perfect-freehand`, and `lucide/icons.json`) are vendored in `public/vendor/`,
and fonts are self-hosted. Server runtime dependencies in `package.json`
include `jose` (Google OIDC ID token verification), `@aws-sdk/client-sesv2`
(transactional email verification and password reset, with a local development
console/file fallback), `confusables` and `unicode-case-folding` (UTS #39
homograph and case-folding protection for usernames), `unique-names-generator`
(memorable account pseudonyms), `sharp` (loaded lazily for tile stitching
and downsampling so the server can boot without it), and `@sentry/bun`
(optional server error, trace, and log reporting). CLI and server terminal
dashboards are built with `@opentui/core`. Atlas runs without advertising or
analytics, and relies entirely on vanilla TypeScript bundled and executed by
Bun.

<a href="https://atlas.verticordia.com:11680/maps/totk/?loc=281856&map=hyrule">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/screenshots/wide-5-totk-dark.jpg">
    <img alt="Marker details and location links" src="public/screenshots/wide-5-totk.jpg">
  </picture>
</a>

<a href="https://atlas.verticordia.com:11680/maps/elden-ring/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/screenshots/wide-4-search-dark.jpg">
    <img alt="Search: the results replace the list, and the map shows only the matches" src="public/screenshots/wide-4-search.jpg">
  </picture>
</a>

## Getting Started

Building and running Atlas requires [Bun](https://bun.sh/), managed via
[`mise`](https://mise.jdx.dev/) or installed standalone.

```bash
# Build client bundles into public/
bun run build

# Typecheck the entire repository
bun run typecheck

# Run the test suite (runs in parallel and concurrent across CPU cores)
bun run test

# Run tests directly or pass custom filters
bun test [files]

# Snapshot and rotate a live SQLite backup of data/atlas.db
bun run backup

# Format code
bun fmt
```

## Running the server

`bun run start` builds the client bundles, then starts `server/server.ts`
(the HTTP static server, tile engine, and sync API). On an interactive
terminal it also opens a dashboard for live request, tile, card, and sync
monitoring, browsing the game catalog, and running scrape, update, prune, and
card jobs in background tabs. Pass `--no-tui` to run without the dashboard.

<img alt="Server dashboard TUI showing the games catalog" src="public/screenshots/dashboard-tui-catalog.jpg" width="720">

## Sentry

Server-side error, trace, and log reporting uses `@sentry/bun` when
`SENTRY_DSN` is set. Copy `.env.sentry.example` to `.env.sentry`, or export
the variable in the process environment. When `SENTRY_DSN` is unset, Sentry
stays off so tests, CI, and local runs keep working.

- `SENTRY_DSN`: project DSN. Required to send events.
- `SENTRY_ENVIRONMENT`: environment name. Falls back to `NODE_ENV`,
  then `development`.
- `SENTRY_RELEASE`: release id. Falls back to the current git SHA.
- `SENTRY_TRACES_SAMPLE_RATE`: trace sample rate from `0` to `1`.
  Defaults to `1` outside production and `0.1` in production.
- `SENTRY_VERIFY`: set to `1` outside production to enable
  `GET /__sentry-verify`, which throws a test error.

The SDK does not send client IPs, cookies, request headers, bodies, or query
strings. The browser map client is not instrumented: it has zero npm runtime
dependencies, and the Sentry browser SDK would exceed the current `app.js`
bundle budget.

## License

Verticordia Atlas is free software licensed under the [GNU Affero General
Public License v3 (AGPL-3.0-only)](LICENSE).