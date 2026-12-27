# Ultima

Free FLAC for [Mochy-Music](https://github.com/realidkroo/Mochy-Music), no account, no
subscription. A web module that fans out to free sources in parallel and returns
lossless streams Mochy can play.

Live at **https://mochy-qobuz.arshaan-imam.workers.dev** (Cloudflare Workers) —
add it in Mochy under Settings → Modules → Find more sources:

```
https://mochy-qobuz.arshaan-imam.workers.dev/manifest.json
```

![Ultima logo](vercel/public/logo.png)

## Sources

| Source | What it serves | Status |
|---|---|---|
| Monochrome (`tracks.monochrome.st`) | Mainstream, FLAC | Search live; streams are probed before inlining and dropped when session-gated (401) |
| Instable (`instable.arcod.xyz`) | Qobuz catalog, up to 24-bit FLAC | Live; the auth gate is presence-only, a dummy `Authorization` header passes |
| Muzo Data (`data.kouzu.in`) | YouTube Music search + real 16-bit FLAC resolve, 1 credit per play, 100 free credits/day | Live, needs `MUZO_API_KEY` |
| Archive.org | Live shows, 78s, netlabels, FLAC | Live; multi-track items are expanded into individual tracks |
| ArchivePool discovery | Qobuz instance URLs, when the pool has live ones | Optional and dormant without `ARCHIVEPOOL_READ_KEY`; checked 2026-12-07, the pool had no live Qobuz instances |

Qobuz community instances were removed in v2.1.0: no live free instance exists,
and Qobuz has banned Qobuz-DL accounts since Oct 2025. The removed code is kept
in `qobuz-instances-removed.js`. v2.2.0 can rediscover instances through
ArchivePool if a read key is configured and live instances return; pooled
account credentials are deliberately not used.

## How it works

`worker.js` is the whole module, one file, no build step. It speaks Mochy's web
module protocol:

- `GET /manifest.json` — id, name, version, resources, look
- `GET /search?q=` — tracks from every source, relevance-ranked, deduped by
  ISRC or title/artist/duration, then interleaved so no source fills the whole
  answer. Capped at 10; stream URLs are inlined for the top candidates so
  Mochy skips `/stream` calls. Provider searches are cached on a warm
  instance for 10 minutes, which also avoids repeat Muzo search credits.
- `GET /stream/{id}?quality=` — resolves a stream URL; Muzo tracks resolve
  lazily here (1 credit) and the audio is proxied server-side so the API key
  never leaves the server

IDs are `f1:<src>:<...>:<trackId>` (`m` Monochrome, `n` Instable, `q`
ArchivePool-discovered Qobuz, `z` Muzo, `i` Archive.org).

Run the mocked provider tests with:

```bash
node --loader ./test-loader.mjs --test worker.test.mjs
```

## Deploy

### Cloudflare Workers (live)

`wrangler.toml` is the deploy config (`mochy-qobuz`); `logo-png.bin` and
`banner-webp.bin` are the module artwork, imported as Data modules. Set
`MUZO_API_KEY` (and optionally `SEREIN_BASE_URL`) as Worker secrets, then
`wrangler deploy`. The old Vercel deployment is retired.

### Anywhere else

`worker.js` exports a `fetch` handler in the Workers format; `server.mjs` adapts
it to plain Node. `wrangler.toml` is the Cloudflare Workers config.

## Env vars

| Var | Required | Notes |
|---|---|---|
| `MONO_SERVERS` | No | Comma-separated Monochrome servers; default `https://tracks.monochrome.st` |
| `MUZO_API_KEY` | No | Muzo Data key (free at https://data.kouzu.in/console, 100 credits/day). Provider is skipped entirely when unset |
| `ARCHIVEPOOL_READ_KEY` | No | ArchivePool read key. Enables Qobuz instance discovery only; skipped entirely when unset |
| `ARCHIVEPOOL_URL` | No | ArchivePool base URL; default `https://archivepool.vercel.app` |
| `SEREIN_BASE_URL` | No | Optional Serein source base URL; skipped when unset |

## Notes

- Mochy web manifests have no icon field, so the logo shows on the site, not in
  Mochy's module list. Enabling the module tints Mochy violet (`accentColor`
  `#8B5CF6`).
- `worker-qobuz-direct.js` is the earlier direct-Qobuz version (own paid token,
  MD5 request signing), kept as an upgrade path.
- Free FLAC has one honest trade: these are community-run servers. They go down,
  get slow, disappear. The worker tracks failing servers and skips them briefly,
  races everything in parallel, and never lets one dead server hold up a search.
