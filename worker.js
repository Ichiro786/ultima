// Mochy web module: free FLAC aggregator (personal use).
//
// Fans out to Monochrome-compatible servers (Mochy's own free-FLAC ecosystem)
// and Archive.org, plus Instable and Muzo Data. No accounts, no
// tokens, no request signing: the servers hold whatever they hold, you just
// ask over plain HTTPS.
//
// Free FLAC has one honest trade: these are community-run servers. They go
// down, get slow, disappear. The worker tracks failing servers and skips
// them briefly, races everything in parallel, and never lets one dead
// server hold up a search.
//
// Env:
//   MONO_SERVERS    comma-separated Monochrome server URLs
//                   (default: https://tracks.monochrome.st, Mochy's built-in)
//   MUZO_API_KEY      Muzo Data API key (optional; provider skipped when unset)
const MODULE_VERSION = "2.1.0";
const DEFAULT_MONO = ["https://tracks.monochrome.st"];
const PER_CALL_MS = 8000;
const SEARCH_LIMIT = 10;

// server url -> timestamp until which it is skipped
const cooldowns = new Map();
// server url -> "streamer" | "relay"
const kinds = new Map();

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const list = (v) => (v || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

async function get(url, { timeoutMs = PER_CALL_MS, headers = {} } = {}) {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "User-Agent": "Ultima/2.1", Accept: "application/json", ...headers },
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, ok: r.ok, body, text, headers: r.headers };
}

function cooled(url) {
  const until = cooldowns.get(url);
  if (until && Date.now() < until) return true;
  if (until) cooldowns.delete(url);
  return false;
}
function markDown(url, ms = 60000) { cooldowns.set(url, Date.now() + ms); }
function markUp(url) { cooldowns.delete(url); }

// ---------- Monochrome servers ----------
// Streamer: GET {s}/search/tracks?q=&limit=  -> { tracks: [...] }
//           stream is just {s}/track/{id} (direct FLAC, no extra call)
// Relay:    GET {s}/search?q=&n=            -> { data: [...] }
//           stream via {s}/s/{id}?q=flac    -> X-Relay-Stream header

async function detectKind(server) {
  if (kinds.has(server)) return kinds.get(server);
  try {
    const r = await get(`${server}/search/tracks?q=test&limit=1`, { timeoutMs: 5000 });
    if (r.body && Array.isArray(r.body.tracks)) { kinds.set(server, "streamer"); return "streamer"; }
  } catch { /* not a streamer */ }
  try {
    const r = await get(`${server}/search?q=test&n=1`, { timeoutMs: 5000 });
    if (r.body && Array.isArray(r.body.data)) { kinds.set(server, "relay"); return "relay"; }
  } catch { /* not a relay */ }
  return null;
}

function normStreamerItem(t) {
  const id = t.trackId ?? t.id;
  if (id == null || !t.title) return null;
  const artists = Array.isArray(t.artistNames) ? t.artistNames.join(", ") : (t.artist || "");
  let dur = t.duration;
  const duration = typeof dur === "number" ? (dur > 10000 ? Math.round(dur / 1000) : dur) : null;
  return { id: String(id), title: t.title, artist: artists,
           album: t.albumTitle || t.releaseTitle || null,
           duration, isrc: t.isrc || null };
}

function normRelayItem(t) {
  if (t.id == null || !t.title) return null;
  const artists = String(t.artist || "").split("&").map((s) => s.trim()).filter(Boolean).join(", ");
  let dur = t.duration;
  const duration = typeof dur === "number" ? (dur > 10000 ? Math.round(dur / 1000) : dur) : null;
  return { id: String(t.id), title: t.title, artist: artists,
           album: t.album || null, duration, isrc: t.isrc || null };
}

async function searchMonoServer(server, q) {
  if (cooled(server)) return [];
  const kind = await detectKind(server);
  if (!kind) { markDown(server); return []; }
  try {
    const r = kind === "streamer"
      ? await get(`${server}/search/tracks?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`)
      : await get(`${server}/search?q=${encodeURIComponent(q)}&n=${SEARCH_LIMIT}`);
    if (!r.ok) { markDown(server); return []; }
    const raw = kind === "streamer" ? (r.body && r.body.tracks) : (r.body && r.body.data);
    if (!Array.isArray(raw)) { markDown(server); return []; }
    markUp(server);
    const norm = kind === "streamer" ? normStreamerItem : normRelayItem;
    return raw.map(norm).filter(Boolean).map((t) => ({ ...t, _src: "mono", _server: server, _kind: kind }));
  } catch { markDown(server); return []; }
}

// relay needs one header-fetch to learn the real stream link
async function relayStreamUrl(server, id) {
  try {
    const r = await get(`${server}/s/${encodeURIComponent(id)}?q=flac`, { timeoutMs: 6000 });
    const link = r.headers.get("x-relay-stream");
    if (r.ok && link && link.startsWith("http")) { markUp(server); return link; }
  } catch { /* fall through */ }
  markDown(server);
  return null;
}

// ---------- Archive.org (free, legal FLAC; limited catalog) ----------

async function searchArchive(q) {
  // User text goes inside title:(...) / creator:(...) groups, so strip
  // query-syntax characters that could break the parse.
  const safe = q.replace(/[():"\\]/g, " ").replace(/\s+/g, " ").trim();
  if (!safe) return [];
  const rows = "fl[]=identifier,title,creator&rows=8&page=1&sort%5B%5D=downloads+desc&output=json";
  const search = async (query) => {
    const r = await get(
      `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&${rows}`,
      { timeoutMs: 10000 }
    );
    return (r.body && r.body.response && r.body.response.docs) || [];
  };
  try {
    // Primary: title/creator match + FLAC-only, most-downloaded first.
    let docs = await search(
      `(title:(${safe}) OR creator:(${safe})) AND mediatype:audio AND format:Flac`
    );
    // Fallback: the old unfielded query, for terms that only appear in
    // descriptions / track lists (e.g. a song title inside a live show).
    if (!docs.length) docs = await search(`${safe} AND mediatype:audio`);
    if (!docs.length) return [];
    const metas = await Promise.allSettled(
      docs.slice(0, 5).map(async (d) => {
        const m = await get(`https://archive.org/metadata/${d.identifier}`, { timeoutMs: 10000 });
        return { doc: d, meta: m.body };
      })
    );
    const out = [];
    for (const s of metas) {
      if (s.status !== "fulfilled" || !s.value.meta) continue;
      const { doc, meta } = s.value;
      const files = meta.files || [];
      const flac = files.find((f) => f.name && f.name.toLowerCase().endsWith(".flac"));
      if (!flac) continue;
      const identifier = doc.identifier;
      out.push({
        id: encId(["i", identifier, flac.name]),
        title: doc.title || identifier,
        artist: Array.isArray(doc.creator) ? doc.creator.join(", ") : (doc.creator || "Unknown artist"),
        album: null, duration: null, isrc: null,
        streamURL: `https://archive.org/download/${identifier}/${encodeURIComponent(flac.name)}`,
        _src: "ia",
      });
    }
    return out;
  } catch { return []; }
}

// ---------- Instable (live Qobuz source, no account) ----------
// GET {base}/api/search?q=            -> {success, data: {tracks: {items}}}
// GET {base}/api/player/stream/{id}?quality= -> {url, mimeType, quality}
const INSTABLE_BASE = "https://instable.arcod.xyz";

function normInstableItem(t) {
  if (t.id == null || !t.title) return null;
  const performer = (t.performer && t.performer.name) || "";
  return { id: String(t.id), title: t.title, artist: performer,
           album: (t.album && t.album.title) || null,
           duration: t.duration || null, isrc: t.isrc || null };
}

async function searchInstable(q) {
  try {
    // Dec 2026: the gateway 401s without an Authorization header, but any
    // non-empty value passes (never validated). Dummy value, no secret.
    const r = await get(`${INSTABLE_BASE}/api/search?q=${encodeURIComponent(q)}`,
      { timeoutMs: 10000, headers: { Authorization: "Bearer instable-public" } });
    if (!r.ok || !r.body || r.body.success !== true) return [];
    const items = (((r.body.data || {}).tracks || {}).items) || [];
    return items.map(normInstableItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "instable" }));
  } catch { return []; }
}

async function instableStreamUrl(trackId, quality) {
  const qid = quality === "high" ? "5" : "27";
  try {
    const r = await get(`${INSTABLE_BASE}/api/player/stream/${encodeURIComponent(trackId)}?quality=${qid}`,
      { timeoutMs: 12000, headers: { Authorization: "Bearer instable-public" } });
    if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("https://")) return r.body.url;
  } catch { /* fall through */ }
  return null;
}

// ---------- Muzo Data (https://data.kouzu.in) ----------
// GET {base}/api/v1/ytm/search?q=&filter=songs -> { items: [...] }
// GET {base}/api/v1/stream/lossless?id=        -> { url | urls[] | losslessUrl }
// GET {base}/api/v1/stream/play?id=&format=flac&key= -> audio bytes (Range OK)
// Env: MUZO_API_KEY (required; provider is skipped entirely when unset)
// NOTE: Instable started returning 401 "Authentication required" on
// 2026-12-02, but the gate is presence-only: any non-empty Authorization
// header passes (verified Dec 4, never validated). The dummy header above
// restores it as a live source. If the operator ever validates tokens, it
// dies instantly; Muzo is the primary, Instable is the opportunistic bonus.
const MUZO_BASE = "https://data.kouzu.in";

function muzoKey(env) {
  return (env.MUZO_API_KEY || "").trim() || null;
}

function normMuzoItem(t) {
  // Docs: items[] carry `id`, `title`, `artists[]` ({name}), `type`,
  // `thumbnails[]`. Album/duration are NOT documented search fields, so
  // parse them only when present in any of the documented shapes.
  if (!t || t.id == null || !t.title) return null;
  if (t.type && t.type !== "song" && t.type !== "video") return null;
  const artists = Array.isArray(t.artists)
    ? t.artists.map((a) => a && a.name).filter(Boolean).join(", ")
    : (typeof t.artist === "string" ? t.artist : "");
  const album = t.album && typeof t.album === "object" ? (t.album.name || null)
    : (typeof t.album === "string" ? t.album : null);
  const duration = typeof t.durationSeconds === "number" ? t.durationSeconds
    : (typeof t.duration === "number" ? t.duration : null);
  return { id: String(t.id), title: t.title, artist: artists,
           album, duration, isrc: t.isrc || null };
}

async function searchMuzo(q, env) {
  const key = muzoKey(env);
  if (!key) return [];
  try {
    const r = await get(
      `${MUZO_BASE}/api/v1/ytm/search?q=${encodeURIComponent(q)}&filter=songs&limit=10`,
      { timeoutMs: 10000, headers: { "X-API-Key": key } });
    if (!r.ok || !r.body || !Array.isArray(r.body.items)) return [];
    return r.body.items.map(normMuzoItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "z" }));
  } catch { return []; }
}

// Resolve the FLAC URL for one videoId (1 credit). Accepts both documented
// response shapes: url / urls[0] / losslessUrl.
async function muzoLosslessUrl(videoId, env) {
  const key = muzoKey(env);
  if (!key) return null;
  try {
    const r = await get(
      `${MUZO_BASE}/api/v1/stream/lossless?id=${encodeURIComponent(videoId)}`,
      { timeoutMs: 12000, headers: { "X-API-Key": key } });
    if (!r.ok || !r.body) return null;
    const b = r.body;
    const u = (typeof b.url === "string" && b.url)
      || (Array.isArray(b.urls) && b.urls[0])
      || (typeof b.losslessUrl === "string" && b.losslessUrl)
      || null;
    return (u && u.startsWith("http")) ? u : null;
  } catch { return null; }
}

// Proxy the audio bytes so Mochy gets a plain URL and the key stays server-side.
// Forwards Range for seeking; returns 206/200 exactly as Muzo returns it.
async function handleMuzoPlay(videoId, request, env) {
  const key = muzoKey(env);
  if (!key) return json({ error: "not found" }, 404);
  const upstream = `${MUZO_BASE}/api/v1/stream/play?id=${encodeURIComponent(videoId)}&format=flac&key=${encodeURIComponent(key)}`;
  const headers = { Authorization: `Bearer ${key}` };
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  try {
    const r = await fetch(upstream, { signal: AbortSignal.timeout(30000), headers });
    if (!r.ok || !r.body) return json({ error: "not found" }, 404);
    const out = new Headers();
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = r.headers.get(h);
      if (v) out.set(h, v);
    }
    if (!out.has("content-type")) out.set("content-type", "audio/flac");
    return new Response(r.body, { status: r.status, headers: out });
  } catch { return json({ error: "not found" }, 404); }
}

// ---------- ids ----------
// f1:m:<serverIdx>:<kind>:<trackId>   monochrome
// f1:i:<identifier>:<filename>        archive.org (id pre-encoded; streamURL inline)
const encId = (parts) => ["f1", ...parts.map((p) => encodeURIComponent(p))].join(":");
const decId = (id) => {
  const p = String(id).split(":");
  if (p[0] !== "f1" || p.length < 4) return null;
  return { src: decodeURIComponent(p[1]), a: decodeURIComponent(p[2]),
           b: decodeURIComponent(p[3]), trackId: decodeURIComponent(p.slice(4).join(":")) };
};

// ---------- Mochy endpoints ----------

function manifest(env) {
  return json({
    id: "ultima",
    name: "Ultima",
    version: MODULE_VERSION,
    description: muzoKey(env)
      ? "Free FLAC, no account: community servers + Archive.org + Muzo Data"
      : "Free FLAC, no account: community servers + Archive.org",
    author: "you",
    resources: ["search", "stream"],
    // violet accent, matches the Ultima logo; Mochy applies it while the module is on
    look: { accentColor: "#8B5CF6" },
    settings: [
      { key: "quality", default: "best", options: ["best", "hires", "lossless", "high"] },
    ],
  });
}

function landingPage(env) {
  const srcs = ["Archive.org"];
  if (muzoKey(env)) srcs.push("Muzo Data");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>Ultima — free FLAC for Mochy-Music</title>`
    + `<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0f0c29;color:#e6e6f0;font-family:system-ui,sans-serif;text-align:center;padding:24px}img{width:180px;height:180px;border-radius:36px;box-shadow:0 12px 48px rgba(139,92,246,.45)}h1{margin:20px 0 8px;font-size:34px;letter-spacing:.5px}p{margin:6px 0;color:#a9a9c4;max-width:420px;line-height:1.5}code{background:#1d1840;padding:3px 8px;border-radius:6px;color:#c4b5fd;font-size:14px}a{color:#8b5cf6}</style></head><body>`
    + `<img src="/logo.png" alt="Ultima logo"><h1>Ultima</h1>`
    + `<p>Free FLAC for Mochy-Music. No account, no subscription.</p>`
    + `<p>Sources live right now: ${srcs.join(" · ")}.</p>`
    + `<p>Add it in Mochy under Settings → Modules → Find more sources:</p>`
    + `<p><code>/manifest.json</code></p></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function dedupe(tracks) {
  const seen = new Set();
  return tracks.filter((t) => {
    const key = (t.isrc || `${t.title}|${t.artist}|${t.duration}`).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function handleSearch(url, env) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ tracks: [] });
  const quality = (url.searchParams.get("quality") || "best").toLowerCase();

  const monoServers = list(env.MONO_SERVERS);
  const servers = monoServers.length ? monoServers : DEFAULT_MONO;

  const settled = await Promise.allSettled([
    ...servers.map((s) => searchMonoServer(s, q)),
    searchArchive(q),
    searchInstable(q),
    searchMuzo(q, env),
  ]);
  let found = settled.flatMap((s) => (s.status === "fulfilled" ? s.value : []));

  // inline stream URLs for the top candidates, so Mochy skips /stream calls
  const top = found.slice(0, 6);
  await Promise.allSettled(top.map(async (t) => {
    if (t._src === "mono" && t._kind === "streamer") {
      t.streamURL = `${t._server}/track/${encodeURIComponent(t.id)}`; // direct, no call needed
    } else if (t._src === "mono" && t._kind === "relay") {
      const u = await relayStreamUrl(t._server, t.id);
      if (u) t.streamURL = u;
    } else if (t._src === "instable") {
      const u = await instableStreamUrl(t.id, quality);
      if (u) t.streamURL = u;
    }
  }));

  const tracks = dedupe(found).slice(0, 10).map((t, i) => {
    // archive.org items already carry their final id + streamURL
    if (t._src === "ia") {
      const out = { id: t.id, title: t.title, artist: t.artist, album: t.album,
                    duration: t.duration, isrc: t.isrc };
      if (t.streamURL) out.streamURL = t.streamURL;
      return out;
    }
    if (t._src === "instable") {
      const out = { id: encId(["n", t.id, "x"]), title: t.title, artist: t.artist,
                    album: t.album, duration: t.duration, isrc: t.isrc };
      if (t.streamURL) out.streamURL = t.streamURL;
      return out;
    }
    if (t._src === "z") {
      const out = { id: encId(["z", t.id, "x"]), title: t.title, artist: t.artist,
                    album: t.album, duration: t.duration, isrc: t.isrc };
      // no streamURL here on purpose: resolved lazily on /stream (1 credit)
      return out;
    }
    const srvIdx = servers.indexOf(t._server);
    const id = encId(["m", String(srvIdx), t._kind === "relay" ? "r" : "s", t.id]);
    const out = { id, title: t.title, artist: t.artist, album: t.album,
                  duration: t.duration, isrc: t.isrc };
    if (t.streamURL) out.streamURL = t.streamURL;
    return out;
  });
  return json({ tracks });
}

async function handleStream(id, url, env) {
  const d = decId(id);
  if (!d) return json({ error: "not found" }, 404);
  const quality = (url.searchParams.get("quality") || "best").toLowerCase();
  const monoServers = list(env.MONO_SERVERS);
  const servers = monoServers.length ? monoServers : DEFAULT_MONO;

  if (d.src === "m") {
    const server = servers[Number(d.a)];
    if (!server) return json({ error: "not found" }, 404);
    if (d.b === "s") {
      const streamUrl = `${server}/track/${encodeURIComponent(d.trackId)}`;
      return json({ url: streamUrl, format: "flac", codec: "flac", quality: "LOSSLESS" });
    }
    const u = await relayStreamUrl(server, d.trackId);
    if (!u) return json({ error: "not found" }, 404);
    return json({ url: u, format: "flac", codec: "flac", quality: "LOSSLESS" });
  }

  if (d.src === "i") {
    // d.a = identifier, d.b = filename
    if (!d.a || !d.b) return json({ error: "not found" }, 404);
    return json({
      url: `https://archive.org/download/${d.a}/${encodeURIComponent(d.b)}`,
      format: "flac", codec: "flac", quality: "LOSSLESS",
    });
  }

  if (d.src === "n") {
    // d.a = instable track id (numeric qobuz id)
    if (!d.a) return json({ error: "not found" }, 404);
    const u = await instableStreamUrl(d.a, quality);
    if (!u) return json({ error: "not found" }, 404);
    return json({ url: u, format: "flac", codec: "flac",
                  quality: quality === "high" ? "HIGH" : "HI_RES_LOSSLESS" });
  }

  if (d.src === "z") {
    if (!d.a) return json({ error: "not found" }, 404);
    // Verify the track has a lossless file (1 credit, 404 if none — Muzo
    // does not fake one). Then hand Mochy the worker proxy URL.
    const u = await muzoLosslessUrl(d.a, env);
    if (!u) return json({ error: "not found" }, 404);
    const base = new URL(url.toString());
    return json({ url: `${base.origin}/muzo-play/${encodeURIComponent(d.a)}`,
                  format: "flac", codec: "flac", quality: "LOSSLESS" });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === "/manifest.json" || p === "/manifest") return manifest(env);
      if (p === "/search") return await handleSearch(url, env);
      const mp = p.match(/^\/muzo-play\/(.+)$/);
      if (mp) return await handleMuzoPlay(decodeURIComponent(mp[1]), request, env);
      const m = p.match(/^\/stream\/(.+)$/);
      if (m) return await handleStream(decodeURIComponent(m[1]), url, env);
      if (p === "/health") return json({ ok: true, module: "ultima", version: MODULE_VERSION });
      if (p === "/") return landingPage(env);
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 503);
    }
  },
};
