# FreeFLAC module: setup

A Mochy web module that streams free FLAC with no account: it fans out to
Monochrome-compatible community servers (Mochy's own free-FLAC ecosystem)
and Qobuz community instances (the ArchiveTune path), in parallel, and
returns the best match.

## What you need

- A Cloudflare account (free tier is plenty) and `wrangler`:
  `npm i -g wrangler`, then `wrangler login`.
- Mochy on your phone.
- No Qobuz account. No tokens. Nothing to scrape.

## 1. Deploy

```
cd mochy-qobuz
wrangler deploy
```

Note the `https://mochy-qobuz.<you>.workers.dev` URL.

## 2. Configure servers (optional)

Out of the box it uses Mochy's built-in default server,
`https://tracks.monochrome.st`. Add more for speed and coverage:

```
wrangler secret put MONO_SERVERS
# e.g. https://tracks.monochrome.st,https://another-server.example
```

Monochrome server URLs come from the Monochrome community (their site and
Discord list servers; Mochy's own Monochrome page has a Servers section too).
The worker auto-detects each server's kind (Streamer or Relay).

Qobuz community instances (optional, ArchiveTune-style):

```
wrangler secret put QOBUZ_INSTANCES
# e.g. https://instance-one.example,https://instance-two.example
```

Instance URLs circulate in the ArchiveTune / Qobuz-instance community
(Discords, GitHub). They rot: when one dies the worker cools it down for a
minute and keeps using the rest, but check your list now and then.

## 3. Add it to Mochy

Settings → Modules → Find more sources → paste
`https://mochy-qobuz.<you>.workers.dev/manifest.json` → Add → open its page
→ turn it on. Put it at the top of Audio Lab → Audio Quality → Provider order.

## 4. Test

```
curl https://mochy-qobuz.<you>.workers.dev/manifest.json
curl "https://mochy-qobuz.<you>.workers.dev/search?q=daft%20punk%20get%20lucky"
```

In Mochy, the module page has Check server and Test playback.

## The honest trade

Free FLAC with no account means community servers, and community servers
are flaky: they go down, slow down, disappear. Mochy's own FAQ says the same
about Monochrome ("the server down, its on their side not us"). This worker
is built for that reality: everything races in parallel, dead servers get a
60-second cooldown, results dedupe by ISRC, and Streamer servers need zero
extra calls (the stream URL is constructed directly).

If you ever get a Qobuz subscription, `worker-qobuz-direct.js` in this folder
is the direct-API version (your own token, signed requests, most reliable
path). Nothing here is legal advice; these ecosystems live in a gray area,
so keep the module personal.

## Files

- `worker.js` — the free aggregator (deploy this)
- `worker-qobuz-direct.js` — direct Qobuz API version (needs paid account)
- `wrangler.toml` — deploy config
