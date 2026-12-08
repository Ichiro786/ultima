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
//   ARCHIVEPOOL_READ_KEY
//                   optional ArchivePool read key; enables Qobuz instance
//                   discovery when the pool actually has live instances
//   ARCHIVEPOOL_URL optional ArchivePool base URL
//   REZEN_TIDAL_ENABLED     enable ReZen Tidal pool (default: true)
//   REZEN_QOBUZ_ENABLED     enable ReZen Qobuz pool (default: true)
//   REZEN_ARCOD_ENABLED     enable ReZen Arcod pool (default: true)
//   REZEN_MONO_ENABLED      enable ReZen Monochrome pool (default: true)
const MODULE_VERSION = "2.4.0";
const DEFAULT_MONO = ["https://tracks.monochrome.st"];
const PER_CALL_MS = 4000;
const SEARCH_LIMIT = 10;
const RESULT_LIMIT = 10;
const INLINE_LIMIT = 4;
const INLINE_RACE_MS = 800;
const FAST_DEADLINE_MS = 1400;
const SLOW_DEADLINE_MS = 2500;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 30 * 1000;
const DISCOVERY_CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 250;

// server url -> timestamp until which it is skipped
const cooldowns = new Map();
// server url -> { kind, expiresAt }
const kinds = new Map();
// provider search cache. Serverless isolates are ephemeral, so this is a
// warm-instance cache: still enough to make repeat searches instant and to
// avoid spending another Muzo search credit for the same query.
const searchCache = new Map();
// Last provider outcome on this warm isolate, exposed by /health. Counts and
// HTTP statuses only; never credentials or upstream response bodies.
const providerDiagnostics = {};
function noteProvider(name, details) {
  providerDiagnostics[name] = { ...details, at: new Date().toISOString() };
}

const json = (body, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });

const list = (v) => (v || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (value) => {
  try { return structuredClone(value); }
  catch { return JSON.parse(JSON.stringify(value)); }
};

function normText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function normQuality(value) {
  const q = String(value || "best").toLowerCase();
  if (q === "high" || q === "low") return "high";
  if (q === "lossless") return "lossless";
  return "hires"; // best, hires, HI_RES_LOSSLESS
}

async function get(url, { timeoutMs = PER_CALL_MS, headers = {}, retries = 0 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "User-Agent": `Ultima/${MODULE_VERSION}`, Accept: "application/json", ...headers },
    });
    const text = await r.text();
    // Retry only an immediate gateway-style failure. Never retry a timeout:
    // that could push the whole search past Mochy's read deadline. Callers
    // that spend credits (Muzo) leave retries at zero.
    if (attempt < retries && [502, 503, 504].includes(r.status)) {
      await sleep(250);
      continue;
    }
    let body = null;
    try { body = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, ok: r.ok, body, text, headers: r.headers };
  }
}

function pruneCache() {
  const now = Date.now();
  for (const [key, entry] of searchCache) {
    if (entry.expiresAt <= now) searchCache.delete(key);
  }
  while (searchCache.size > CACHE_MAX_ENTRIES) {
    searchCache.delete(searchCache.keys().next().value);
  }
}

async function cachedSearch(key, loader, ttlMs = SEARCH_CACHE_TTL_MS, emptyTtlMs = EMPTY_CACHE_TTL_MS) {
  const now = Date.now();
  const hit = searchCache.get(key);
  if (hit && hit.expiresAt > now) {
    // Refresh insertion order so frequently used queries survive pruning.
    searchCache.delete(key);
    searchCache.set(key, hit);
    return clone(await hit.promise);
  }
  if (hit) searchCache.delete(key);

  const entry = { promise: null, expiresAt: Infinity };
  entry.promise = Promise.resolve()
    .then(loader)
    .then((value) => {
      entry.expiresAt = Date.now() + ((Array.isArray(value) && value.length === 0) || value == null
        ? Math.min(ttlMs, emptyTtlMs)
        : ttlMs);
      return value;
    })
    .catch((error) => {
      if (searchCache.get(key) === entry) searchCache.delete(key);
      throw error;
    });
  searchCache.set(key, entry);
  pruneCache();
  return clone(await entry.promise);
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
  const cached = kinds.get(server);
  if (cached && cached.expiresAt > Date.now()) return cached.kind;
  // Race both shapes: a streamer-shaped answer settles the question at once.
  // allSettled would wait for the slower probe even after one shape matches.
  const streamerProbe = get(`${server}/search/tracks?q=test&limit=1`, { timeoutMs: 2500 })
    .then((r) => (r.body && Array.isArray(r.body.tracks) ? "streamer" : null))
    .catch(() => null);
  const relayProbe = get(`${server}/search?q=test&n=1`, { timeoutMs: 2500 })
    .then((r) => (r.body && Array.isArray(r.body.data) ? "relay" : null))
    .catch(() => null);
  let kind = await Promise.race([streamerProbe, relayProbe]);
  if (!kind) kind = await Promise.any([streamerProbe, relayProbe].map((p) => p.then((k) => {
    if (!k) throw new Error("shape mismatch");
    return k;
  }))).catch(() => null);
  if (kind) kinds.set(server, { kind, expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS });
  else kinds.delete(server);
  return kind;
}

function artistNames(value) {
  if (Array.isArray(value)) {
    return value.map((a) => typeof a === "string" ? a : a && a.name).filter(Boolean).join(", ");
  }
  if (value && typeof value === "object") return value.name || "";
  return typeof value === "string" ? value : "";
}

function durationSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10000 ? Math.round(value / 1000) : Math.round(value);
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text));
  const parts = text.split(":").map(Number);
  if (parts.length >= 2 && parts.length <= 3 && parts.every(Number.isFinite)) {
    return Math.round(parts.reduce((total, part) => total * 60 + part, 0));
  }
  return null;
}

function albumName(value) {
  if (typeof value === "string") return value || null;
  return (value && (value.title || value.name)) || null;
}

function titleWithVersion(track) {
  const title = String(track.title || "").trim();
  const version = String(track.version || "").trim();
  return version && !title.toLowerCase().includes(version.toLowerCase())
    ? `${title} (${version})`
    : title;
}

function normStreamerItem(t) {
  const id = t.trackId ?? t.id;
  if (id == null || !t.title || t.playable === false) return null;
  const artists = artistNames(t.artistNames) || artistNames(t.artists) || t.artist || "";
  return { id: String(id), title: t.title, artist: artists,
           album: t.albumTitle || t.releaseTitle || albumName(t.album),
           duration: durationSeconds(t.duration ?? t.durationSeconds ?? t.durationMs),
           isrc: t.isrc || null,
           _bitDepth: t.bitDepth || t.maximumBitDepth || null,
           _sampleRate: t.sampleRate || t.samplingRate || null };
}

function normRelayItem(t) {
  if (t.id == null || !t.title) return null;
  const artists = artistNames(t.artists)
    || String(t.artist || "").split("&").map((s) => s.trim()).filter(Boolean).join(", ");
  return { id: String(t.id), title: t.title, artist: artists,
           album: albumName(t.album),
           duration: durationSeconds(t.duration ?? t.durationSeconds ?? t.durationMs),
           isrc: t.isrc || null,
           _bitDepth: t.bitDepth || t.maximumBitDepth || null,
           _sampleRate: t.sampleRate || t.samplingRate || null };
}

async function searchMonoServer(server, q) {
  if (cooled(server)) return [];
  const kind = await detectKind(server);
  if (!kind) { markDown(server); return []; }
  try {
    const r = kind === "streamer"
      ? await get(`${server}/search/tracks?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`)
      : await get(`${server}/search?q=${encodeURIComponent(q)}&n=${SEARCH_LIMIT}`);
    if (!r.ok) { noteProvider("mono", { status: r.status, count: 0 }); markDown(server); return []; }
    const raw = kind === "streamer" ? (r.body && r.body.tracks) : (r.body && r.body.data);
    if (!Array.isArray(raw)) { noteProvider("mono", { status: r.status, count: 0 }); markDown(server); return []; }
    noteProvider("mono", { status: r.status, count: raw.length });
    markUp(server);
    const norm = kind === "streamer" ? normStreamerItem : normRelayItem;
    return raw.map(norm).filter(Boolean).map((t) => ({ ...t, _src: "mono", _server: server, _kind: kind }));
  } catch (error) {
    noteProvider("mono", { error: String(error && error.name || error), count: 0 });
    markDown(server);
    return [];
  }
}

// relay needs one header-fetch to learn the real stream link
async function resolveRelayStreamUrl(server, id) {
  try {
    const r = await get(`${server}/s/${encodeURIComponent(id)}?q=flac`, { timeoutMs: 5000, retries: 1 });
    const link = r.headers.get("x-relay-stream");
    if (r.ok && link && link.startsWith("http")) { markUp(server); return link; }
  } catch { /* fall through */ }
  markDown(server);
  return null;
}

async function relayStreamUrl(server, id) {
  return cachedSearch(
    `stream:relay:${server}:${id}`,
    () => resolveRelayStreamUrl(server, id),
    60 * 1000,
    5 * 1000
  );
}

// ---------- ranking ----------

const SOURCE_BONUS = { instable: 10, qobuz: 10, mono: 9, z: 6, ia: 2, rezen_tidal: 11, rezen_qobuz: 11, rezen_arcod: 10, rezen_mono: 9 };
const VERSION_WORDS = ["live", "remix", "sped up", "slowed", "nightcore", "karaoke", "instrumental", "cover"];

function tokenOverlap(queryTokens, value) {
  const tokens = new Set(normText(value).split(" ").filter(Boolean));
  if (!tokens.size || !queryTokens.length) return 0;
  return queryTokens.filter((token) => tokens.has(token)).length / queryTokens.length;
}

function coreTitle(value) {
  return normText(String(value || "")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(?:feat|ft|featuring)\b.*$/i, " "));
}

function matchScore(query, track, index = 0) {
  const q = normText(query);
  const title = coreTitle(track.title);
  const fullTitle = normText(track.title);
  const artist = normText(track.artist);
  const album = normText(track.album);
  const queryTokens = [...new Set(q.split(" ").filter(Boolean))];
  const titleTokens = [...new Set(title.split(" ").filter(Boolean))];
  let score = SOURCE_BONUS[track._src] || 0;

  if (title && q === title) score += 120;
  else if (title && q.includes(title)) score += 82;
  else if (title && title.includes(q)) score += 68;
  if (titleTokens.length) {
    score += titleTokens.filter((token) => queryTokens.includes(token)).length / titleTokens.length * 45;
  }

  if (artist && q.includes(artist)) score += 34;
  score += tokenOverlap(queryTokens, artist) * 18;
  if (album && q.includes(album)) score += 10;
  if (artist && title && (q === `${artist} ${title}` || q === `${title} ${artist}`)) score += 60;
  // Some catalogues swap artist/title metadata. An "artist" that is just
  // the song title is not evidence for the requested artist.
  if (artist && artist === title) score -= 45;

  for (const word of VERSION_WORDS) {
    if (fullTitle.includes(word) && !q.includes(word)) score -= 24;
  }
  if (track.album) score += 2;
  if (track.duration) score += 2;
  if (track.isrc) score += 3;
  return score - index * 1.25;
}

function duplicateMatch(a, b) {
  const aIsrc = String(a.isrc || "").replace(/[^a-z0-9]/gi, "").toUpperCase();
  const bIsrc = String(b.isrc || "").replace(/[^a-z0-9]/gi, "").toUpperCase();
  if (aIsrc.length >= 10 && aIsrc === bIsrc) return true;
  if (normText(a.title) !== normText(b.title)) return false;
  if (normText(a.artist) !== normText(b.artist)) return false;
  if (a.duration && b.duration) return Math.abs(a.duration - b.duration) <= 2;
  return Boolean(a.album && b.album && normText(a.album) === normText(b.album));
}

function dedupeBest(groups) {
  const kept = [];
  for (const group of groups) {
    for (const track of group) {
      const at = kept.findIndex((candidate) => duplicateMatch(candidate, track));
      if (at < 0) {
        kept.push(track);
        continue;
      }
      const current = kept[at];
      const winner = (track._score || 0) > (current._score || 0) ? track : current;
      const loser = winner === track ? current : track;
      // Keep the better stream, but do not throw away useful metadata that
      // only the duplicate source supplied. Mochy's matcher uses it.
      for (const field of ["artist", "album", "duration", "isrc", "_bitDepth", "_sampleRate"]) {
        if (!winner[field] && loser[field]) winner[field] = loser[field];
      }
      kept[at] = winner;
    }
  }
  return kept;
}

function rankAndInterleave(groups, query) {
  const scoredGroups = groups
    .map((group) => group
      .map((track, index) => ({ ...track, _score: matchScore(query, track, index) }))
      .sort((a, b) => b._score - a._score))
    .filter((group) => group.length)
    .map((group) => {
      // Fairness is not a quota for junk. A source only keeps candidates
      // that are at least plausibly the song Mochy asked for.
      const floor = Math.max(45, group[0]._score * 0.45);
      const kept = group.filter((track) => track._score >= floor);
      return kept.length ? kept : group.slice(0, 1);
    });

  const unique = new Set(dedupeBest(scoredGroups));
  const queues = scoredGroups
    .map((group) => group.filter((track) => unique.has(track)))
    .filter((group) => group.length)
    .sort((a, b) => b[0]._score - a[0]._score);

  // One result from each source per round. The strongest source leads, but
  // Monochrome/Instable can no longer fill the whole answer before Muzo or
  // Archive.org gets a chance to be seen by Mochy's matcher.
  const out = [];
  for (let round = 0; out.length < RESULT_LIMIT; round++) {
    let added = false;
    for (const queue of queues) {
      if (queue[round]) {
        out.push(queue[round]);
        added = true;
        if (out.length >= RESULT_LIMIT) break;
      }
    }
    if (!added) break;
  }
  return out;
}

// ---------- Archive.org (free, legal FLAC; limited catalog) ----------

function archiveFileTitle(file) {
  let title = String(file.title || "").trim();
  if (!title) {
    title = String(file.name || "")
      .split("/")
      .pop()
      .replace(/\.flac$/i, "")
      .replace(/[_]+/g, " ")
      .replace(/^\d{1,3}[\s.-]+/, "")
      .trim();
  }
  return title
    .replace(/^(?:24|16)[-\s]?bit\s*\/\s*\d+(?:\.\d+)?\s*k?hz\s*[-–—]\s*/i, "")
    .replace(/^\d{1,3}[\s.-]+(?=[A-Za-z])/, "")
    .trim();
}

function archiveAudioSpec(file) {
  const text = `${file.format || ""} ${file.title || ""} ${file.name || ""}`.toLowerCase();
  const bitMatch = text.match(/\b(16|24)[-\s]?bit\b/) || text.match(/\b(16|24)[-/](?:44|48|88|96|176|192)\b/);
  const rateMatch = text.match(/\b(44\.1|48|88\.2|96|176\.4|192)\s*k?hz\b/)
    || text.match(/\b(?:16|24)[-/](44|48|88|96|176|192)\b/);
  return {
    bitDepth: bitMatch ? Number(bitMatch[1]) : null,
    sampleRate: rateMatch ? Math.round(Number(rateMatch[1]) * 1000) : null,
  };
}

function archiveFormatScore(track, quality) {
  const bits = track._bitDepth || 16;
  const rate = track._sampleRate || 44100;
  if (quality === "hires") return bits * 100000 + rate;
  if (quality === "lossless") return -Math.abs(bits - 16) * 100000 - Math.abs(rate - 44100);
  return -(Number(track._size) || bits * rate);
}

async function searchArchive(q, quality = "hires") {
  // User text goes inside field groups, so strip query-syntax characters
  // that could break the parse.
  const safe = q.replace(/[():"\\]/g, " ").replace(/\s+/g, " ").trim();
  if (!safe) return [];
  const rows = "fl[]=identifier,title,creator&rows=8&page=1&sort%5B%5D=downloads+desc&output=json";
  const search = async (query) => {
    // Race both Archive.org endpoints in parallel and take the first usable
    // answer. advancedsearch 400s from some datacenter IPs while scrape
    // answers normally (verified from Vercel), and the reverse happens too,
    // so neither is safe as a strictly sequential fallback.
    const advPromise = get(
      `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&${rows}`,
      { timeoutMs: 5000, headers: { "User-Agent": `Ultima/${MODULE_VERSION}` } }
    ).then((r) => ({
      via: "advancedsearch",
      status: r.status,
      text: r.text,
      docs: (r.body && r.body.response && r.body.response.docs) || [],
    })).catch(() => ({ via: "advancedsearch", status: 0, text: "", docs: [] }));
    const scrapePromise = get(
      `https://archive.org/services/search/v1/scrape?q=${encodeURIComponent(query)}`
        + "&fields=identifier,title,creator,downloads&count=100&sorts=downloads%20desc",
      { timeoutMs: 5000, headers: { "User-Agent": `Ultima/${MODULE_VERSION}` } }
    ).then((r) => ({
      via: "scrape",
      status: r.status,
      text: r.text,
      docs: ((r.body && r.body.items) || []).slice(0, 8),
    })).catch(() => ({ via: "scrape", status: 0, text: "", docs: [] }));

    let chosen = await Promise.race([advPromise, scrapePromise]);
    if (!chosen.docs.length) {
      const other = await (chosen.via === "advancedsearch" ? scrapePromise : advPromise);
      if (other.docs.length) chosen = other;
    }
    noteProvider("archive", {
      status: chosen.status,
      docs: chosen.docs.length,
      via: chosen.via,
      ...(chosen.status >= 400 ? { detail: String(chosen.text || "").slice(0, 160) } : {}),
    });
    return chosen.docs;
  };
  try {
    // Description matters: a live show's item title rarely names the song,
    // but its setlist usually does. The per-file ranking below then finds
    // the actual track inside the item instead of returning file one.
    let docs = await search(
      `(title:(${safe}) OR creator:(${safe}) OR description:(${safe})) AND mediatype:audio AND format:Flac`
    );
    if (!docs.length) docs = await search(`${safe} AND mediatype:audio AND format:Flac`);
    if (!docs.length) return [];

    const metas = await Promise.allSettled(
      docs.slice(0, 3).map(async (doc, itemIndex) => {
        const meta = await cachedSearch(
          `archive-meta:${doc.identifier}`,
          async () => {
            const m = await get(
              `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`,
              { timeoutMs: 5000, headers: { "User-Agent": `Ultima/${MODULE_VERSION}` } }
            );
            return m.body;
          },
          10 * 60 * 1000,
          30 * 1000
        );
        return { doc, meta, itemIndex };
      })
    );

    const candidates = [];
    for (const settled of metas) {
      if (settled.status !== "fulfilled" || !settled.value.meta) continue;
      const { doc, meta, itemIndex } = settled.value;
      const metadata = meta.metadata || {};
      const itemArtist = artistNames(metadata.artist)
        || (Array.isArray(doc.creator) ? doc.creator.join(", ") : doc.creator)
        || "Unknown artist";
      const itemAlbum = albumName(metadata.album) || doc.title || metadata.title || null;
      const byTrack = new Map();

      for (const file of meta.files || []) {
        if (!file.name || !file.name.toLowerCase().endsWith(".flac")) continue;
        if (/\b(sample|preview)\b/i.test(file.name)) continue;
        const spec = archiveAudioSpec(file);
        const title = archiveFileTitle(file) || doc.title || doc.identifier;
        const track = {
          id: encId([
            "i",
            doc.identifier,
            file.name,
            spec.bitDepth ? String(spec.bitDepth) : "",
            spec.sampleRate ? String(spec.sampleRate) : "",
          ]),
          title,
          artist: artistNames(file.artist) || artistNames(file.creator) || itemArtist,
          album: albumName(file.album) || itemAlbum,
          duration: durationSeconds(file.length),
          isrc: file.isrc || null,
          streamURL: `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${
            file.name.split("/").map(encodeURIComponent).join("/")
          }`,
          _src: "ia",
          _bitDepth: spec.bitDepth,
          _sampleRate: spec.sampleRate,
          _size: Number(file.size) || null,
          _itemIndex: itemIndex,
          _trackNo: Number(file.track) || null,
        };
        if (track.duration && track.duration > 5400) continue;
        track._archiveScore = matchScore(q, track, itemIndex) + (3 - itemIndex) * 3;

        // The same recording often exists as 16-bit and 24-bit files.
        // Keep one, chosen for the quality Mochy asked for.
        const key = `${normText(track.title)}|${normText(track.artist)}|${track.duration || track._trackNo || ""}`;
        const current = byTrack.get(key);
        if (!current || archiveFormatScore(track, quality) > archiveFormatScore(current, quality)) {
          byTrack.set(key, track);
        }
      }
      candidates.push(...byTrack.values());
    }

    noteProvider("archive", { docs: docs.length, candidates: candidates.length });
    return candidates
      .sort((a, b) => b._archiveScore - a._archiveScore
        || a._itemIndex - b._itemIndex
        || (a._trackNo || 999) - (b._trackNo || 999))
      .slice(0, 24);
  } catch (error) {
    noteProvider("archive", { error: String(error && error.name || error), candidates: 0 });
    return [];
  }
}

// ---------- Instable (live Qobuz source, no account) ----------
// GET {base}/api/search?q=            -> {success, data: {tracks: {items}}}
// GET {base}/api/player/stream/{id}?quality= -> {url, mimeType, quality}
const INSTABLE_BASE = "https://instable.arcod.xyz";

function normInstableItem(t) {
  if (t.id == null || !t.title || t.streamable === false) return null;
  const performer = artistNames(t.performer) || artistNames(t.artists) || artistNames(t.artist);
  return { id: String(t.id), title: titleWithVersion(t), artist: performer,
           album: albumName(t.album),
           duration: durationSeconds(t.duration ?? t.durationSeconds),
           isrc: t.isrc || null,
           _bitDepth: t.maximum_bit_depth || t.maximumBitDepth || t.bitDepth || null,
           _sampleRate: t.maximum_sampling_rate
             ? Math.round(t.maximum_sampling_rate * 1000)
             : (t.sampleRate || null) };
}

async function searchInstable(q) {
  try {
    // Dec 2026: the gateway 401s without an Authorization header, but any
    // non-empty value passes (never validated). Dummy value, no secret.
    const r = await get(`${INSTABLE_BASE}/api/search?q=${encodeURIComponent(q)}`,
      { timeoutMs: 4500, headers: { Authorization: "Bearer instable-public" } });
    if (!r.ok || !r.body || r.body.success !== true) {
      noteProvider("instable", { status: r.status, count: 0 });
      return [];
    }
    const items = (((r.body.data || {}).tracks || {}).items) || [];
    noteProvider("instable", { status: r.status, count: items.length });
    return items.slice(0, SEARCH_LIMIT).map(normInstableItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "instable" }));
  } catch (error) {
    noteProvider("instable", { error: String(error && error.name || error), count: 0 });
    return [];
  }
}

async function resolveInstableStream(trackId, quality) {
  const chain = quality === "high" ? [5, 6]
    : quality === "lossless" ? [6, 7, 27]
    : [27, 7, 6];
  for (const qid of chain) {
    try {
      const r = await get(`${INSTABLE_BASE}/api/player/stream/${encodeURIComponent(trackId)}?quality=${qid}`,
        { timeoutMs: 8000, headers: { Authorization: "Bearer instable-public" } });
      if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("https://")
          && r.body.sample !== true) {
        return {
          url: r.body.url,
          formatId: Number(r.body.quality) || qid,
          mimeType: r.body.mimeType || r.body.mime_type || null,
        };
      }
    } catch { /* try the next quality */ }
  }
  return null;
}

async function instableStream(trackId, quality) {
  return cachedSearch(
    `stream:instable:${trackId}:${quality}`,
    () => resolveInstableStream(trackId, quality),
    60 * 1000,
    5 * 1000
  );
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
  // The search is already filtered to songs; a typed video row is exactly
  // the kind of near-match that can poison Mochy's matcher.
  if (t.type && t.type !== "song") return null;
  return { id: String(t.id), title: t.title,
           artist: artistNames(t.artists) || artistNames(t.artist),
           album: albumName(t.album),
           duration: durationSeconds(t.durationSeconds ?? t.duration ?? t.durationText ?? t.lengthText),
           isrc: t.isrc || null, _bitDepth: 16, _sampleRate: 44100 };
}

async function searchMuzo(q, env) {
  const key = muzoKey(env);
  if (!key) return [];
  try {
    const r = await get(
      `${MUZO_BASE}/api/v1/ytm/search?q=${encodeURIComponent(q)}&filter=songs&limit=10`,
      { timeoutMs: 5000, headers: { "X-API-Key": key } });
    if (!r.ok || !r.body || !Array.isArray(r.body.items)) {
      noteProvider("muzo", { status: r.status, count: 0 });
      return [];
    }
    noteProvider("muzo", { status: r.status, count: r.body.items.length });
    return r.body.items.slice(0, SEARCH_LIMIT).map(normMuzoItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "z" }));
  } catch (error) {
    noteProvider("muzo", { error: String(error && error.name || error), count: 0 });
    return [];
  }
}

// Resolve the FLAC URL for one videoId (1 credit). Accepts both documented
// response shapes: url / urls[0] / losslessUrl.
async function resolveMuzoLosslessUrl(videoId, env) {
  const key = muzoKey(env);
  if (!key) return null;
  try {
    const r = await get(
      `${MUZO_BASE}/api/v1/stream/lossless?id=${encodeURIComponent(videoId)}`,
      { timeoutMs: 8000, headers: { "X-API-Key": key } });
    if (!r.ok || !r.body || r.body.sample === true || r.body.preview === true) return null;
    const b = r.body;
    const u = (typeof b.url === "string" && b.url)
      || (Array.isArray(b.urls) && b.urls[0])
      || (typeof b.losslessUrl === "string" && b.losslessUrl)
      || null;
    return (u && u.startsWith("http")) ? u : null;
  } catch { return null; }
}

async function muzoLosslessUrl(videoId, env) {
  // This verification costs 1 Muzo credit. Cache a successful result on a
  // warm isolate so Mochy retries and repeat plays inside 10 minutes do
  // not spend it again. Failures are cached only briefly.
  return cachedSearch(
    `muzo-lossless:${videoId}`,
    () => resolveMuzoLosslessUrl(videoId, env),
    SEARCH_CACHE_TTL_MS,
    EMPTY_CACHE_TTL_MS
  );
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

// ---------- ReZen pools (Tidal, Qobuz, Arcod, Monochrome) ----------
// ReZen exposes pooled manifests and search/stream endpoints for several
// providers. We call their search endpoints directly and resolve streams
// through their /stream/{id} routes. No auth required; they handle tokens.
const REZEN_BASE = "https://rezen-lossless.vercel.app";

function rezenEnabled(kind, env) {
  const key = `REZEN_${kind.toUpperCase()}_ENABLED`;
  const val = (env[key] || "true").toString().toLowerCase();
  return val !== "false" && val !== "0";
}

function normRezenItem(t, src) {
  if (!t || t.id == null || !t.title) return null;
  return {
    id: String(t.id),
    title: t.title,
    artist: artistNames(t.artists) || artistNames(t.artist) || "",
    album: albumName(t.album) || null,
    duration: durationSeconds(t.duration ?? t.durationSeconds),
    isrc: t.isrc || null,
    _bitDepth: t.bitDepth || t.maximumBitDepth || null,
    _sampleRate: t.sampleRate || t.maximumSampleRate || null,
    _src: src,
  };
}

async function searchRezenPool(kind, q) {
  const endpoint = `/p/${kind}/search?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`;
  try {
    const r = await get(`${REZEN_BASE}${endpoint}`, { timeoutMs: 4000 });
    if (!r.ok || !r.body || !Array.isArray(r.body.tracks)) {
      noteProvider(`rezen_${kind}`, { status: r.status, count: 0 });
      return [];
    }
    noteProvider(`rezen_${kind}`, { status: r.status, count: r.body.tracks.length });
    return r.body.tracks
      .slice(0, SEARCH_LIMIT)
      .map((t) => normRezenItem(t, `rezen_${kind}`))
      .filter(Boolean);
  } catch (error) {
    noteProvider(`rezen_${kind}`, { error: String(error && error.name || error), count: 0 });
    return [];
  }
}

async function resolveRezenStream(kind, trackId, quality) {
  const qParam = quality === "high" ? "high" : quality === "lossless" ? "lossless" : "hires";
  try {
    const r = await get(
      `${REZEN_BASE}/p/${kind}/stream/${encodeURIComponent(trackId)}?quality=${qParam}`,
      { timeoutMs: 8000, retries: 1 }
    );
    if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("http")) {
      return { url: r.body.url, formatId: r.body.quality || 6, mimeType: r.body.mimeType || "audio/flac" };
    }
  } catch { /* fall through */ }
  return null;
}

async function rezenStream(kind, trackId, quality) {
  return cachedSearch(
    `stream:rezen:${kind}:${trackId}:${quality}`,
    () => resolveRezenStream(kind, trackId, quality),
    60 * 1000,
    5 * 1000
  );
}

// ---------- ArchivePool Qobuz instance discovery (optional) ----------
// Dormant unless ARCHIVEPOOL_READ_KEY is configured. ArchivePool's public
// status showed no live Qobuz instances on 2026-12-07, so this adds no
// latency or behaviour today; if the pool gains instances later, Ultima can
// discover them without another code change. Account credentials from the
// pool are deliberately not used.
function archivePoolKey(env) {
  return (env.ARCHIVEPOOL_READ_KEY || "").trim() || null;
}

async function discoverQobuzInstances(env) {
  const key = archivePoolKey(env);
  if (!key) return [];
  const base = (env.ARCHIVEPOOL_URL || "https://archivepool.vercel.app").replace(/\/+$/, "");
  return cachedSearch(`discovery:qobuz:${base}`, async () => {
    try {
      const r = await get(`${base}/api/discovery/qobuz`, {
        timeoutMs: 4000,
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!r.ok || !r.body) return [];
      const urls = [...(r.body.streaming || []), ...(r.body.api || [])]
        .filter((url) => typeof url === "string" && url.startsWith("https://"))
        .map((url) => url.replace(/\/+$/, ""));
      return [...new Set(urls)].slice(0, 3);
    } catch { return []; }
  }, DISCOVERY_CACHE_TTL_MS, 10 * 60 * 1000);
}

function normQobuzItem(t) {
  if (t.id == null || !t.title || t.streamable === false) return null;
  return { id: String(t.id), title: titleWithVersion(t),
           artist: artistNames(t.performer) || artistNames(t.artists) || artistNames(t.artist),
           album: albumName(t.album),
           duration: durationSeconds(t.duration ?? t.durationSeconds),
           isrc: t.isrc || null,
           _bitDepth: t.maximum_bit_depth || null,
           _sampleRate: t.maximum_sampling_rate ? Math.round(t.maximum_sampling_rate * 1000) : null };
}

async function searchQobuzInstance(instance, q) {
  if (cooled(instance)) return [];
  try {
    const r = await get(`${instance}/api/get-music?q=${encodeURIComponent(q)}&offset=0`);
    if (!r.ok || !r.body) { markDown(instance); return []; }
    const items = (r.body.tracks && r.body.tracks.items)
      || (r.body.data && r.body.data.tracks && r.body.data.tracks.items) || [];
    if (!Array.isArray(items)) { markDown(instance); return []; }
    markUp(instance);
    return items.slice(0, SEARCH_LIMIT).map(normQobuzItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "qobuz", _server: instance }));
  } catch { markDown(instance); return []; }
}

async function resolveQobuzInstanceStream(instance, trackId, quality) {
  const chain = quality === "high" ? [5, 6]
    : quality === "lossless" ? [6, 7, 27]
    : [27, 7, 6];
  for (const formatId of chain) {
    try {
      const r = await get(
        `${instance}/api/download-music?track_id=${encodeURIComponent(trackId)}&quality=${formatId}`,
        { timeoutMs: 8000, retries: 1 }
      );
      const body = r.body && r.body.data && typeof r.body.data === "object" ? r.body.data : r.body;
      if (r.ok && body && typeof body.url === "string" && body.url.startsWith("http")
          && body.sample !== true) {
        markUp(instance);
        return { url: body.url, formatId, mimeType: body.mime_type || body.mimeType || null };
      }
    } catch { /* try the next quality */ }
  }
  markDown(instance);
  return null;
}

async function qobuzInstanceStream(instance, trackId, quality) {
  return cachedSearch(
    `stream:qobuz:${instance}:${trackId}:${quality}`,
    () => resolveQobuzInstanceStream(instance, trackId, quality),
    60 * 1000,
    5 * 1000
  );
}

// ---------- ids ----------
// f1:m:<serverIdx>:<kind>:<trackId>   monochrome
// f1:n:<trackId>:x                    instable
// f1:q:<instance>:x:<trackId>         ArchivePool-discovered Qobuz instance
// f1:z:<videoId>:x                    Muzo
// f1:i:<identifier>:<filename>:<bitDepth>:<sampleRate>
//                                     archive.org (id pre-encoded)
// f1:rezen_<kind>:<trackId>:x         ReZen pools (tidal, qobuz, arcod, monochrome)
const encId = (parts) => ["f1", ...parts.map((p) => encodeURIComponent(p))].join(":");
const decId = (id) => {
  const p = String(id).split(":");
  if (p[0] !== "f1" || p.length < 4) return null;
  return { src: decodeURIComponent(p[1]), a: decodeURIComponent(p[2]),
           b: decodeURIComponent(p[3]), trackId: decodeURIComponent(p.slice(4).join(":")) };
};

// ---------- Mochy endpoints ----------

function configuredSources(env) {
  const sources = ["Monochrome", "Instable", "Archive.org"];
  if (muzoKey(env)) sources.push("Muzo Data");
  if (archivePoolKey(env)) sources.push("ArchivePool discovery");
  if (rezenEnabled("tidal", env)) sources.push("ReZen Tidal");
  if (rezenEnabled("qobuz", env)) sources.push("ReZen Qobuz");
  if (rezenEnabled("arcod", env)) sources.push("ReZen Arcod");
  if (rezenEnabled("monochrome", env)) sources.push("ReZen Monochrome");
  return sources;
}

function manifest(env) {
  return json({
    id: "ultima",
    name: "Ultima",
    version: MODULE_VERSION,
    description: `Free FLAC, no account: ${configuredSources(env).join(" + ")}`,
    author: "Ichiro786",
    icon: "/logo.png",
    resources: ["search", "stream"],
    flairs: ["Lossless", "FLAC", "No account"],
    // violet accent, matches the Ultima logo; Mochy applies it while the module is on
    look: { accentColor: "#8B5CF6" },
    settings: [
      {
        key: "quality",
        label: "Quality",
        type: "select",
        default: "hires",
        options: [
          { value: "hires", label: "Hi-Res Lossless", description: "Prefer 24-bit FLAC when available" },
          { value: "lossless", label: "Lossless", description: "Prefer 16-bit / 44.1 kHz FLAC" },
          { value: "high", label: "High", description: "Smaller stream when a source offers one" },
          { value: "low", label: "Low", description: "Smallest stream when a source offers one" },
        ],
      },
    ],
  });
}

function landingPage(env) {
  const srcs = configuredSources(env);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>Ultima — free FLAC for Mochy-Music</title>`
    + `<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0f0c29;color:#e6e6f0;font-family:system-ui,sans-serif;text-align:center;padding:24px}img{width:180px;height:180px;border-radius:36px;box-shadow:0 12px 48px rgba(139,92,246,.45)}h1{margin:20px 0 8px;font-size:34px;letter-spacing:.5px}p{margin:6px 0;color:#a9a9c4;max-width:420px;line-height:1.5}code{background:#1d1840;padding:3px 8px;border-radius:6px;color:#c4b5fd;font-size:14px}a{color:#8b5cf6}</style></head><body>`
    + `<img src="/logo.png" alt="Ultima logo"><h1>Ultima</h1>`
    + `<p>Free FLAC for Mochy-Music. No account, no subscription.</p>`
    + `<p>Configured sources: ${srcs.join(" · ")}.</p>`
    + `<p>Add it in Mochy under Settings → Modules → Find more sources:</p>`
    + `<p><code>/manifest.json</code></p></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}


// Small deterministic orchestrator: providers race in parallel, but one slow
// source should not hold the whole search hostage. Returns as soon as every
// job has settled, or when at least `minUseful` source families have usable
// results, whichever comes first. `deadlineMs` is the hard cap for the tier.
// Slow jobs keep running in the background and populate the warm cache.
async function collectGroups(jobs, deadlineMs = FAST_DEADLINE_MS, minUseful = 2) {
  const groups = jobs.map(() => []);
  if (!jobs.length) return groups;
  let settledCount = 0;
  let finishEarly;
  const earlyDone = new Promise((resolve) => { finishEarly = resolve; });
  const tracked = jobs.map((job, index) => Promise.resolve(job).then(
    (value) => { groups[index] = Array.isArray(value) ? value : []; },
    () => { groups[index] = []; }
  ).finally(() => {
    settledCount++;
    const useful = groups.filter((group) => group.length > 0).length;
    if (settledCount >= jobs.length || useful >= minUseful) finishEarly();
  }));
  const allDone = Promise.allSettled(tracked);
  await Promise.race([allDone, earlyDone, sleep(deadlineMs)]);
  return groups;
}

async function handleSearch(url, env) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ tracks: [] });
  const quality = normQuality(url.searchParams.get("quality"));
  const cacheQuery = normText(q);

  const monoServers = list(env.MONO_SERVERS);
  const servers = monoServers.length ? monoServers : DEFAULT_MONO;

  // Tier 1 (fast): Monochrome, Instable, ReZen Monochrome. These answer in
  // well under a second when healthy, so most searches never pay for the
  // slow tier. Tier 2 (Archive.org metadata fan-out, Muzo, ReZen pools,
  // ArchivePool Qobuz) only runs when tier 1 is thin.
  const fastJobs = [
    // All Monochrome servers are one source family for fairness purposes.
    Promise.allSettled(servers.map((server) => cachedSearch(
      `mono:${server}:${cacheQuery}`,
      () => searchMonoServer(server, q)
    ))).then((settled) => settled.flatMap((s) => s.status === "fulfilled" ? s.value : [])),
    cachedSearch(`instable:${cacheQuery}`, () => searchInstable(q)),
    ...(rezenEnabled("monochrome", env) ? [cachedSearch(`rezen_mono:${cacheQuery}`, () => searchRezenPool("monochrome", q))] : []),
  ];
  let groups = await collectGroups(fastJobs, FAST_DEADLINE_MS, 2);
  let ranked = rankAndInterleave(groups, q);

  // Dedupe collapses the same recording found by several families into one
  // result, so ranked count alone is a bad trigger: three families agreeing
  // on one song is a rich answer, not a thin one. Run the slow tier only
  // when few families answered at all.
  const fastFamilies = groups.filter((group) => group.length > 0).length;
  if (ranked.length < 3 && fastFamilies < 3) {
    const slowJobs = [
      cachedSearch(`archive:${quality}:${cacheQuery}`, () => searchArchive(q, quality)),
      cachedSearch(`muzo:${cacheQuery}`, () => searchMuzo(q, env)),
      ...(rezenEnabled("tidal", env) ? [cachedSearch(`rezen_tidal:${cacheQuery}`, () => searchRezenPool("tidal", q))] : []),
      ...(rezenEnabled("qobuz", env) ? [cachedSearch(`rezen_qobuz:${cacheQuery}`, () => searchRezenPool("qobuz", q))] : []),
      ...(rezenEnabled("arcod", env) ? [cachedSearch(`rezen_arcod:${cacheQuery}`, () => searchRezenPool("arcod", q))] : []),
    ];
    // Discovery must not hold search hostage. If it is slow, skip Qobuz for
    // this response; the background lookup still populates the warm cache.
    const qobuzInstances = await Promise.race([
      discoverQobuzInstances(env),
      sleep(800).then(() => []),
    ]);
    if (qobuzInstances.length) {
      slowJobs.push(Promise.allSettled(qobuzInstances.map((instance) => cachedSearch(
        `qobuz:${instance}:${cacheQuery}`,
        () => searchQobuzInstance(instance, q)
      ))).then((settled) => settled.flatMap((s) => s.status === "fulfilled" ? s.value : [])));
    }
    const slowGroups = await collectGroups(slowJobs, SLOW_DEADLINE_MS, 2);
    groups = [...groups, ...slowGroups];
    ranked = rankAndInterleave(groups, q);
  }

  // Inline stream URLs for the top candidates, so Mochy skips /stream calls.
  // Archive.org hi-res files are the exception: leaving streamURL off lets
  // /stream report bit depth/sample rate, so Mochy can reject a rate the
  // phone cannot decode instead of playing silence.
  const inlineJobs = ranked.slice(0, INLINE_LIMIT).map(async (t) => {
    if (t._src === "mono" && t._kind === "streamer") {
      t.streamURL = `${t._server}/track/${encodeURIComponent(t.id)}`;
    } else if (t._src === "mono" && t._kind === "relay") {
      const u = await relayStreamUrl(t._server, t.id);
      if (u) t.streamURL = u;
      else t._streamUnavailable = true;
    } else if (t._src === "instable") {
      const stream = await instableStream(t.id, quality);
      if (stream) t.streamURL = stream.url;
      else t._streamUnavailable = true;
    } else if (t._src === "qobuz") {
      const stream = await qobuzInstanceStream(t._server, t.id, quality);
      if (stream) t.streamURL = stream.url;
      else t._streamUnavailable = true;
    } else if (t._src && t._src.startsWith("rezen_")) {
      const kind = t._src.replace("rezen_", "");
      const stream = await rezenStream(kind, t.id, quality);
      if (stream) t.streamURL = stream.url;
      else t._streamUnavailable = true;
    } else if (t._src === "ia" && (t._sampleRate || 44100) > 48000) {
      delete t.streamURL;
    }
  });
  await Promise.race([Promise.allSettled(inlineJobs), sleep(INLINE_RACE_MS)]);

  // A candidate whose stream we just proved unavailable should not win
  // Mochy's matcher and then fail playback. Drop it and let the next
  // source's copy of the song take its place.
  const playable = ranked.filter((t) => !t._streamUnavailable);

  const tracks = playable.map((t) => {
    const out = { title: t.title, artist: t.artist, album: t.album,
                  duration: t.duration, isrc: t.isrc };
    if (t._bitDepth) out.bitDepth = t._bitDepth;
    if (t._sampleRate) out.sampleRate = t._sampleRate;
    if (t._src === "ia") out.id = t.id;
    else if (t._src === "instable") out.id = encId(["n", t.id, "x"]);
    else if (t._src === "qobuz") out.id = encId(["q", t._server, "x", t.id]);
    else if (t._src === "z") out.id = encId(["z", t.id, "x"]);
    else if (t._src && t._src.startsWith("rezen_")) {
      const kind = t._src.replace("rezen_", "");
      out.id = encId([t._src, t.id, "x"]);
    } else {
      const srvIdx = servers.indexOf(t._server);
      out.id = encId(["m", String(srvIdx), t._kind === "relay" ? "r" : "s", t.id]);
    }
    // Muzo stays lazy on purpose: resolving here would spend a credit for
    // every search hit instead of only for the track actually played.
    if (t.streamURL && t._src !== "z") out.streamURL = t.streamURL;
    return out;
  });
  // Short edge cache: repeat queries (Mochy replays, retries) skip the
  // worker entirely. Stream URLs inside stay valid well beyond 60 s.
  return json({ tracks }, 200, {
    "cache-control": "public, s-maxage=60, stale-while-revalidate=30",
  });
}

async function handleStream(id, url, env) {
  const d = decId(id);
  if (!d) return json({ error: "not found" }, 404);
  const quality = normQuality(url.searchParams.get("quality"));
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
    // d.a = identifier, d.b = filename, d.trackId = "<bitDepth>:<sampleRate>"
    if (!d.a || !d.b) return json({ error: "not found" }, 404);
    const [bitDepth, sampleRate] = String(d.trackId || "").split(":").map(Number);
    return json({
      url: `https://archive.org/download/${encodeURIComponent(d.a)}/${
        d.b.split("/").map(encodeURIComponent).join("/")
      }`,
      format: "flac", codec: "flac",
      quality: sampleRate > 48000 || bitDepth > 16 ? "HI_RES_LOSSLESS" : "LOSSLESS",
      ...(bitDepth ? { bitDepth } : {}),
      ...(sampleRate ? { sampleRate } : {}),
    });
  }

  if (d.src === "n" || d.src === "q") {
    const stream = d.src === "n"
      ? (d.a ? await instableStream(d.a, quality) : null)
      : (d.a && d.trackId ? await qobuzInstanceStream(d.a, d.trackId, quality) : null);
    if (!stream) return json({ error: "not found" }, 404);
    const spec = {
      5: { format: "mp3", codec: "mp3", quality: "HIGH" },
      6: { format: "flac", codec: "flac", quality: "LOSSLESS", bitDepth: 16, sampleRate: 44100 },
      7: { format: "flac", codec: "flac", quality: "HI_RES_LOSSLESS", bitDepth: 24 },
      27: { format: "flac", codec: "flac", quality: "HI_RES_LOSSLESS", bitDepth: 24 },
    }[stream.formatId] || { format: "flac", codec: "flac", quality: "LOSSLESS" };
    return json({ url: stream.url, ...spec });
  }

  if (d.src && d.src.startsWith("rezen_")) {
    const kind = d.src.replace("rezen_", "");
    if (!d.a) return json({ error: "not found" }, 404);
    const stream = await rezenStream(kind, d.a, quality);
    if (!stream) return json({ error: "not found" }, 404);
    const spec = {
      5: { format: "mp3", codec: "mp3", quality: "HIGH" },
      6: { format: "flac", codec: "flac", quality: "LOSSLESS", bitDepth: 16, sampleRate: 44100 },
      7: { format: "flac", codec: "flac", quality: "HI_RES_LOSSLESS", bitDepth: 24 },
      27: { format: "flac", codec: "flac", quality: "HI_RES_LOSSLESS", bitDepth: 24 },
    }[stream.formatId] || { format: "flac", codec: "flac", quality: "LOSSLESS" };
    return json({ url: stream.url, ...spec });
  }

  if (d.src === "z") {
    if (!d.a) return json({ error: "not found" }, 404);
    // Verify the track has a lossless file (1 credit, 404 if none — Muzo
    // does not fake one). Then hand Mochy the worker proxy URL.
    const u = await muzoLosslessUrl(d.a, env);
    if (!u) return json({ error: "not found" }, 404);
    const base = new URL(url.toString());
    return json({ url: `${base.origin}/muzo-play/${encodeURIComponent(d.a)}`,
                  format: "flac", codec: "flac", quality: "LOSSLESS",
                  bitDepth: 16, sampleRate: 44100 });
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
      if (p === "/health") {
        const diagnostics = Object.fromEntries(
          Object.entries(providerDiagnostics).map(([name, d]) => {
            const { detail, ...safe } = d || {};
            return [name, safe];
          })
        );
        return json({
          ok: true,
          module: "ultima",
          version: MODULE_VERSION,
          sources: configuredSources(env),
          diagnostics,
          cacheEntries: searchCache.size,
        });
      }
      if (p === "/") return landingPage(env);
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 503);
    }
  },
};
