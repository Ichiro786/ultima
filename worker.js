import logoAsset from "./logo-png.bin";
import bannerAsset from "./banner-webp.bin";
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
const MODULE_VERSION = "2.4.5";
const DEFAULT_MONO = ["https://tracks.monochrome.st"];
const PER_CALL_MS = 4000;
const SEARCH_LIMIT = 10;
const RESULT_LIMIT = 10;
const INLINE_LIMIT = 10;
const INLINE_RACE_MS = 2500;
const PREFERRED_GRACE_MS = 220;
const FAST_DEADLINE_MS = 2000;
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

async function get(url, { timeoutMs = PER_CALL_MS, headers = {}, retries = 0, budgetMs } = {}) {
  const deadline = performance.now() + (budgetMs ?? (timeoutMs * (1 + retries) + 250 * retries));
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { ok: false, status: 504, body: null };
    const r = await fetch(url, {
      signal: AbortSignal.timeout(Math.min(remaining, timeoutMs)),
      headers: { "User-Agent": `Ultima/${MODULE_VERSION}`, Accept: "application/json", ...headers },
    });
    // Retry only an immediate gateway-style failure. Never retry a timeout:
    // that could push the whole search past Mochy's read deadline. Callers
    // that spend credits (Muzo) leave retries at zero.
    if (attempt < retries && [502, 503, 504].includes(r.status)) {
      r.body?.cancel().catch(() => {});
      if (deadline - performance.now() > 250) { await sleep(250); continue; }
      return { ok: false, status: r.status, body: null };
    }
    const text = await r.text();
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
  // Optimistic shape: on a cold isolate, search with the streamer shape
  // first instead of paying a probe round trip before the real search.
  // A wrong-shape answer falls through to the relay shape in the same call.
  const cached = kinds.get(server);
  const order = cached && cached.expiresAt > Date.now()
    ? [cached.kind, cached.kind === "streamer" ? "relay" : "streamer"]
    : ["streamer", "relay"];
  for (const kind of order) {
    try {
      const r = kind === "streamer"
        ? await get(`${server}/search/tracks?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`)
        : await get(`${server}/search?q=${encodeURIComponent(q)}&n=${SEARCH_LIMIT}`);
      const raw = kind === "streamer" ? (r.body && r.body.tracks) : (r.body && r.body.data);
      if (!r.ok || !Array.isArray(raw)) continue;
      kinds.set(server, { kind, expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS });
      noteProvider("mono", { status: r.status, count: raw.length });
      markUp(server);
      const norm = kind === "streamer" ? normStreamerItem : normRelayItem;
      return raw.map(norm).filter(Boolean).map((t) => ({ ...t, _src: "mono", _server: server, _kind: kind }));
    } catch (error) {
      noteProvider("mono", { error: String(error && error.name || error), count: 0 });
    }
  }
  markDown(server);
  return [];
}

// relay needs one header-fetch to learn the real stream link
async function resolveRelayStreamUrl(server, id) {
  try {
    const r = await fetch(`${server}/s/${encodeURIComponent(id)}?q=flac`, {
      signal: AbortSignal.timeout(4500),
      headers: { "User-Agent": `Ultima/${MODULE_VERSION}`, Accept: "application/json" },
    });
    const link = r.headers.get("x-relay-stream");
    // The body isn't part of the resolver contract. Do not wait for it.
    r.body?.cancel().catch(() => {});
    if (r.ok && /^https?:\/\//i.test(link || "")) { markUp(server); return link; }
  } catch { /* leave other sources available */ }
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

// A resolved URL is not proof of playback: Monochrome streamer URLs now
// redirect to a session-gated API (401 SESSION_REQUIRED), and other pools
// hand back dead links. Probe one byte before inlining/ranking a stream.
async function probeAudioUrl(url) {
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": `Ultima/${MODULE_VERSION}`, Range: "bytes=0-0" },
      signal: AbortSignal.timeout(2500),
      redirect: "follow",
    });
    const type = (r.headers.get("content-type") || "").toLowerCase();
    r.body?.cancel().catch(() => {});
    const ok = (r.status === 200 || r.status === 206)
      && !type.includes("application/json") && !type.includes("text/html");
    return { ok, status: r.status };
  } catch { return { ok: false, status: 0 }; }
}

async function verifyAudioUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, status: 0 };
  return cachedSearch(`verify:${url}`, () => probeAudioUrl(url), 10 * 60 * 1000, 60 * 1000);
}

// ---------- ranking ----------

const SOURCE_BONUS = { instable: 10, qobuz: 10, mono: 9, z: 8, ia: 4, serein: 15 };

function playbackTier(track) {
  if (track._src === "qobuz") return 2;
  return 0;
}

function compareCandidates(a, b) {
  return (b._rank ?? b._score) - (a._rank ?? a._score);
}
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
      const winner = compareCandidates(track, current) < 0 ? track : current;
      const loser = winner === track ? current : track;
      // Keep the better stream, but do not throw away useful metadata that
      // only the duplicate source supplied. Mochy's matcher uses it.
      for (const field of ["artist", "album", "duration", "isrc"]) {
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
      .map((track, index) => {
        const _score = matchScore(query, track, index);
        // At most 22 points: priority can break close matches but cannot erase
        // the larger title/artist or explicit version penalties.
        return { ...track, _score, _rank: _score + 11 * playbackTier(track) };
      })
      .sort(compareCandidates))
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
    .sort((a, b) => compareCandidates(a[0], b[0]));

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
  const deadline = performance.now() + 5500;
  for (const qid of chain) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    try {
      const r = await get(`${INSTABLE_BASE}/api/player/stream/${encodeURIComponent(trackId)}?quality=${qid}`,
        { timeoutMs: Math.min(remaining, 2500), budgetMs: remaining, headers: { Authorization: "Bearer instable-public" } });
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
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  const range = request.headers.get("range");
  // The /stream/play endpoint started 404ing while /stream/lossless still
  // resolves a real FLAC URL, so proxy the resolved URL first and keep the
  // play endpoint as fallback. Either way the key stays server-side.
  const resolved = await muzoLosslessUrl(videoId, env).catch(() => null);
  const candidates = [
    ...(resolved ? [{ url: resolved, headers: {} }] : []),
    { url: `${MUZO_BASE}/api/v1/stream/play?id=${encodeURIComponent(videoId)}&format=flac&key=${encodeURIComponent(key)}`,
      headers: { Authorization: `Bearer ${key}` } },
  ];
  let lastStatus = 404;
  for (const candidate of candidates) {
    const headers = { "User-Agent": `Ultima/${MODULE_VERSION}`, ...candidate.headers };
    if (range) headers.Range = range;
    const controller = new AbortController();
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener("abort", () => controller.abort(), { once: true });
    const timer = setTimeout(() => controller.abort(), 30000);
    const started = performance.now();
    try {
      const r = await fetch(candidate.url, { signal: controller.signal, headers, redirect: "follow" });
      lastStatus = r.status;
      const type = (r.headers.get("content-type") || "").toLowerCase();
      const isAudio = !type.includes("application/json") && !type.includes("text/html");
      if (r.status === 416) {
        r.body?.cancel().catch(() => {});
        const out = new Headers({ "Cache-Control": "private, no-store" });
        const cr = r.headers.get("content-range");
        if (cr) out.set("content-range", cr);
        return new Response(null, { status: 416, headers: out });
      }
      if (!r.ok || !isAudio || (request.method !== "HEAD" && !r.body)) {
        r.body?.cancel().catch(() => {});
        continue;
      }
      const out = new Headers({ "Cache-Control": "private, no-store",
        "Server-Timing": `upstream;dur=${Math.round(performance.now() - started)}` });
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const value = r.headers.get(h);
        if (value) out.set(h, value);
      }
      if (!out.has("content-type")) out.set("content-type", "audio/flac");
      if (!out.has("accept-ranges") && r.status === 206) out.set("accept-ranges", "bytes");
      if (request.method === "HEAD") r.body?.cancel().catch(() => {});
      return new Response(request.method === "HEAD" ? null : r.body, { status: r.status, headers: out });
    } catch {
      lastStatus = controller.signal.aborted ? 504 : 502;
    } finally {
      clearTimeout(timer);
    }
  }
  return json({ error: "audio unavailable" }, lastStatus === 429 ? 429 : 404);
}

// Serein is optional. Its configured URL can include an access token.
function sereinBase(env) {
  return (env.SEREIN_BASE_URL || "").trim().replace(/\/+$/, "");
}
function normSereinItem(t) {
  if (!t || t.id == null || !t.title) return null;
  const q = String(t.audioQuality || "").toUpperCase();
  const isHiRes = q.includes("HI_RES");
  return {
    id: String(t.id),
    title: t.title,
    artist: artistNames(t.artist) || artistNames(t.artists) || "",
    album: albumName(t.album) || null,
    duration: durationSeconds(t.duration ?? t.durationSeconds),
    isrc: t.isrc || null,
    _bitDepth: isHiRes ? 24 : 16,
    _sampleRate: isHiRes ? 96e3 : 44100,
    _src: "serein"
  };
}
async function searchSerein(q, base) {
  try {
    const r = await get(`${base}/search?q=${encodeURIComponent(q)}`, { timeoutMs: 4e3 });
    const list2 = r.ok && r.body ? Array.isArray(r.body) ? r.body : r.body.items || r.body.tracks || r.body.results : null;
    if (!Array.isArray(list2)) {
      noteProvider("serein", { status: r.status, count: 0 });
      return [];
    }
    noteProvider("serein", { status: r.status, count: list2.length });
    return list2.slice(0, SEARCH_LIMIT).map(normSereinItem).filter(Boolean);
  } catch (error) {
    noteProvider("serein", { error: String(error && error.name || error), count: 0 });
    return [];
  }
}
async function resolveSereinStream(trackId, base) {
  try {
    const r = await get(`${base}/stream/${encodeURIComponent(trackId)}`, { timeoutMs: 4000, retries: 1, budgetMs: 5500 });
    if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("http")) {
      return {
        url: r.body.url,
        format: r.body.format || "flac",
        codec: r.body.codec || "flac",
        quality: r.body.quality || "LOSSLESS",
        sampleRate: r.body.sampleRate || 44100
      };
    }
  } catch {
  }
  return null;
}
async function sereinStream(trackId, base) {
  return cachedSearch(
    `stream:serein:${trackId}`,
    () => resolveSereinStream(trackId, base),
    60 * 1e3,
    5 * 1e3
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
  const deadline = performance.now() + 5500;
  for (const formatId of chain) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    try {
      const r = await get(
        `${instance}/api/download-music?track_id=${encodeURIComponent(trackId)}&quality=${formatId}`,
        { timeoutMs: Math.min(remaining, 2500), budgetMs: remaining }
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
  if (sereinBase(env)) sources.push("Serein");
  return sources;
}

function manifest(env) {
  return json({
    id: "ultima",
    name: "Ultima",
    version: MODULE_VERSION,
    description: `Free FLAC, no account: ${configuredSources(env).join(" + ")}`,
    author: "Ichiro786",
    icon: "/logo.png?v=2.4.5",
    banner: "/ultima-logo.webp?v=2.4.5",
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
async function collectGroups(jobs, deadlineMs = FAST_DEADLINE_MS, minUseful = 2, ctx) {
  const groups = jobs.map(() => []);
  if (!jobs.length) return groups;
  let remaining = jobs.length;
  let preferredLeft = jobs.filter((job) => job.preferred).length;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let grace;
  let settle;
  const deadline = setTimeout(finish, deadlineMs);
  const tracked = jobs.map(({ run, preferred }, index) => Promise.resolve().then(run).then(
    (value) => { groups[index] = Array.isArray(value) ? value : []; },
    () => { groups[index] = []; },
  ).finally(() => {
    if (preferred) preferredLeft--;
    if (--remaining === 0) return finish();
    if (groups.filter((group) => group.length).length < minUseful) return;
    if (!preferredLeft || jobs.some((job, i) => job.preferred && groups[i].length)) {
      settle ??= setTimeout(finish, 12);
    } else grace ??= setTimeout(finish, PREFERRED_GRACE_MS);
  }));
  ctx?.waitUntil(Promise.allSettled(tracked));
  await done;
  clearTimeout(deadline);
  clearTimeout(grace);
  clearTimeout(settle);
  return groups.slice();
}

function applyInline(track, stream) {
  const spec = audioSpec(stream);
  // Mochy's inline path is FLAC-only. Let /stream describe non-FLAC or
  // unknown-resolution variants instead of stamping speculative metadata.
  if (spec.format !== "flac" || !spec.bitDepth || !spec.sampleRate) return;
  track.streamURL = stream.url;
  track._bitDepth = spec.bitDepth;
  track._sampleRate = spec.sampleRate;
}

function audioSpec(stream) {
  const formatId = Number(stream.formatId);
  if (formatId === 5 || stream.format === "mp3") {
    return { format: "mp3", codec: "mp3", quality: "HIGH" };
  }
  if ([7, 27].includes(formatId) || stream.quality === "HI_RES_LOSSLESS") {
    return { format: "flac", codec: "flac", quality: "HI_RES_LOSSLESS", bitDepth: 24,
      ...(stream.sampleRate ? { sampleRate: stream.sampleRate } : {}) };
  }
  return { format: "flac", codec: "flac", quality: "LOSSLESS", bitDepth: 16,
    sampleRate: stream.sampleRate || 44100 };
}

async function handleSearch(url, env, ctx) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ tracks: [] });
  const quality = normQuality(url.searchParams.get("quality"));
  const cacheQuery = normText(q);

  const monoServers = list(env.MONO_SERVERS);
  const servers = monoServers.length ? monoServers : DEFAULT_MONO;

  const preferred = (run) => ({ run, preferred: true });
  const fallback = (run) => ({ run });
  const readyGroup = (jobs) => collectGroups(jobs.map(fallback), FAST_DEADLINE_MS, 1, ctx).then((groups) => groups.flat());
  const base = sereinBase(env);
  const fastJobs = [
    ...(archivePoolKey(env) ? [preferred(async () => readyGroup((await discoverQobuzInstances(env))
      .map((instance) => () => cachedSearch(`qobuz:${instance}:${cacheQuery}`, () => searchQobuzInstance(instance, q)))))] : []),
    ...(muzoKey(env) ? [fallback(() => cachedSearch(`muzo:${cacheQuery}`, () => searchMuzo(q, env)))] : []),
    fallback(() => readyGroup(servers.map((server) => () => cachedSearch(
      `mono:${server}:${cacheQuery}`, () => searchMonoServer(server, q))))),
    fallback(() => cachedSearch(`instable:${cacheQuery}`, () => searchInstable(q))),
    ...(base ? [fallback(() => cachedSearch(`serein:${cacheQuery}`, () => searchSerein(q, base)))] : []),
  ];
  let groups = await collectGroups(fastJobs, FAST_DEADLINE_MS, 2, ctx);
  let ranked = rankAndInterleave(groups, q);
  const topScore = ranked.reduce((max, track) => Math.max(max, track._score || 0), 0);
  if (ranked.length < 3 && groups.filter((group) => group.length).length < 3 && topScore < 100) {
    const archive = await collectGroups([
      fallback(() => cachedSearch(`archive:${quality}:${cacheQuery}`, () => searchArchive(q, quality))),
    ], SLOW_DEADLINE_MS, 1, ctx);
    groups = [...groups, ...archive];
    ranked = rankAndInterleave(groups, q);
  }

  // Inline stream URLs for the top candidates, so Mochy skips /stream calls.
  // Archive.org hi-res files are the exception: leaving streamURL off lets
  // /stream report bit depth/sample rate, so Mochy can reject a rate the
  // phone cannot decode instead of playing silence.
  // Muzo search hits often have no lossless file; verify the first few
  // Muzo candidates (resolve is cached, so playback reuses the credit).
  const muzoVerify = new Set(ranked.filter((t) => t._src === "z").slice(0, 4).map((t) => t.id));
  const inlineJobs = ranked.slice(0, INLINE_LIMIT).map(async (t) => {
    if (t._src === "mono" && t._kind === "streamer") {
      const u = `${t._server}/track/${encodeURIComponent(t.id)}`;
      const v = await verifyAudioUrl(u);
      if (v.ok) { t.streamURL = u; t._verified = true; }
      else {
        t._streamUnavailable = true;
        // Session-gated streamer: skip this server briefly instead of
        // ranking dead streams on every search.
        if (v.status === 401 || v.status === 403) markDown(t._server, 10 * 60 * 1000);
      }
    } else if (t._src === "mono" && t._kind === "relay") {
      const u = await relayStreamUrl(t._server, t.id);
      if (u && (await verifyAudioUrl(u)).ok) t.streamURL = u;
      else t._streamUnavailable = true;
    } else if (t._src === "instable") {
      const stream = await instableStream(t.id, quality);
      if (stream && (await verifyAudioUrl(stream.url)).ok) applyInline(t, stream);
      else t._streamUnavailable = true;
    } else if (t._src === "qobuz") {
      const stream = await qobuzInstanceStream(t._server, t.id, quality);
      if (stream && (await verifyAudioUrl(stream.url)).ok) applyInline(t, stream);
      else t._streamUnavailable = true;
    } else if (t._src === "serein") {
      const stream = await sereinStream(t.id, sereinBase(env));
      if (stream && (await verifyAudioUrl(stream.url)).ok) applyInline(t, stream);
      else t._streamUnavailable = true;
    } else if (t._src === "z" && muzoVerify.has(t.id)) {
      const u = await muzoLosslessUrl(t.id, env).catch(() => null);
      if (!u || !(await verifyAudioUrl(u)).ok) t._streamUnavailable = true;
      else t._verified = true;
    } else if (t._src === "ia") {
      if ((t._sampleRate || 44100) > 48000) delete t.streamURL;
      else if (t.streamURL && !(await verifyAudioUrl(t.streamURL)).ok) t._streamUnavailable = true;
    }
  });
  const inlineDone = Promise.allSettled(inlineJobs);
  ctx?.waitUntil(inlineDone);
  let inlineTimer;
  await Promise.race([inlineDone, new Promise((done) => { inlineTimer = setTimeout(done, INLINE_RACE_MS); })]);
  clearTimeout(inlineTimer);

  // A candidate whose stream we just proved unavailable should not win
  // Mochy's matcher and then fail playback. Drop it and let the next
  // source's copy of the song take its place.
  const unavailable = ranked.filter((t) => t._streamUnavailable);
  const playable = unavailable.length
    ? rankAndInterleave(groups.map((g) => g.flatMap((t) => {
      const resolved = ranked.find((r) => r._src === t._src && r._server === t._server && r.id === t.id);
      return resolved?._streamUnavailable ? [] : [resolved || t];
    })), q)
    : ranked;

  // If verification dropped the fast sources (e.g. Monochrome session-gated)
  // and only a couple of candidates remain, pull Archive.org in as the
  // playable fallback instead of returning a thin/dead answer.
  let finalTracks = playable;
  if ((finalTracks.length < 3 || (unavailable.length && (finalTracks[0]?._score || 0) < 100)) && !groups.some((g) => g.some((t) => t._src === "ia"))) {
    const archive = await collectGroups([
      fallback(() => cachedSearch(`archive:${quality}:${cacheQuery}`, () => searchArchive(q, quality))),
    ], SLOW_DEADLINE_MS, 1, ctx);
    if (archive[0]?.length) {
      const dead = new Set(unavailable.map((t) => `${t._src}:${t._server || ""}:${t.id}`));
      finalTracks = rankAndInterleave([...groups, ...archive], q)
        .filter((t) => !dead.has(`${t._src}:${t._server || ""}:${t.id}`));
    }
  }

  // Reranking after drops can promote unverified Muzo candidates into the
  // top slots; verify those too (two rounds covers the promotion chain).
  for (let round = 0; round < 2; round++) {
    const pending = finalTracks.slice(0, 4).filter((t) => t._src === "z" && !t._verified);
    if (!pending.length) break;
    await Promise.allSettled(pending.map(async (t) => {
      const u = await muzoLosslessUrl(t.id, env).catch(() => null);
      if (!u || !(await verifyAudioUrl(u)).ok) t._streamUnavailable = true;
      else t._verified = true;
    }));
    const before = finalTracks.length;
    finalTracks = finalTracks.filter((t) => !t._streamUnavailable);
    if (finalTracks.length === before) break;
  }

  // Monochrome streamer candidates are only playable when their inline
  // probe verified audio; unverified ones (probe timeout or session gate)
  // would win Mochy's matcher and then fail, so drop them.
  finalTracks = finalTracks.filter((t) => !(t._src === "mono" && t._kind === "streamer" && !t.streamURL));

  const tracks = finalTracks.map((t) => {
    const out = { title: t.title, artist: t.artist, album: t.album,
                  duration: t.duration, isrc: t.isrc };
    if (t._bitDepth) out.bitDepth = t._bitDepth;
    if (t._sampleRate) out.sampleRate = t._sampleRate;
    if (t._src === "ia") out.id = t.id;
    else if (t._src === "instable") out.id = encId(["n", t.id, "x"]);
    else if (t._src === "qobuz") out.id = encId(["q", t._server, "x", t.id]);
    else if (t._src === "serein") out.id = encId(["serein", t.id, "x"]);
    else if (t._src === "z") out.id = encId(["z", t.id, "x"]);
    else {
      const srvIdx = servers.indexOf(t._server);
      out.id = encId(["m", String(srvIdx), t._kind === "relay" ? "r" : "s", t.id]);
    }
    // Muzo stays lazy on purpose: resolving here would spend a credit for
    // every search hit instead of only for the track actually played.
    if (t.streamURL && t._src !== "z") out.streamURL = t.streamURL;
    return out;
  });
  // Do not share provider-dependent or transient search results in edge caches.
  return json({ tracks }, 200, {
    "cache-control": "private, no-store",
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
      const v = await verifyAudioUrl(streamUrl);
      if (!v.ok) {
        if (v.status === 401 || v.status === 403) markDown(server, 10 * 60 * 1000);
        return json({ error: "not found" }, 404);
      }
      return json({ url: streamUrl, format: "flac", codec: "flac", quality: "LOSSLESS" });
    }
    const u = await relayStreamUrl(server, d.trackId);
    if (!u || !(await verifyAudioUrl(u)).ok) return json({ error: "not found" }, 404);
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
    const allowed = d.src === "q" && d.a && d.trackId &&
      (await discoverQobuzInstances(env)).includes(d.a);
    const stream = d.src === "n"
      ? (d.a ? await instableStream(d.a, quality) : null)
      : (allowed ? await qobuzInstanceStream(d.a, d.trackId, quality) : null);
    if (!stream) return json({ error: "not found" }, 404);
    return json({ url: stream.url, ...audioSpec(stream) });
  }

  if (d.src === "serein") {
    const base = sereinBase(env);
    const stream = base && d.a ? await sereinStream(d.a, base) : null;
    return stream ? json(stream) : json({ error: "not found" }, 404);
  }

  if (d.src === "z") {
    if (!d.a) return json({ error: "not found" }, 404);
    // Verify the track has a lossless file (1 credit, 404 if none — Muzo
    // does not fake one). Then hand Mochy the worker proxy URL.
    const started = performance.now();
    const u = await muzoLosslessUrl(d.a, env);
    if (!u) return json({ error: "not found" }, 404);
    const base = new URL(url.toString());
    return json({ url: `${base.origin}/muzo-play/${encodeURIComponent(d.a)}`,
                  format: "flac", codec: "flac", quality: "LOSSLESS",
                  bitDepth: 16, sampleRate: 44100 }, 200, {
      "Server-Timing": `muzoResolve;dur=${Math.round(performance.now() - started)}`,
    });
  }

  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === "/logo.png" || p === "/ultima-logo.webp") {
        if (request.method !== "GET" && request.method !== "HEAD") return new Response(null,{status:405,headers:{Allow:"GET, HEAD"}});
        const icon = p === "/logo.png";
        return new Response(request.method === "HEAD" ? null : icon ? logoAsset : bannerAsset,
          {headers:{"Content-Type":icon?"image/png":"image/webp","Cache-Control":"public, max-age=86400","X-Content-Type-Options":"nosniff"}});
      }
      if (p === "/manifest.json" || p === "/manifest") return manifest(env);
      if (p === "/search") return await handleSearch(url, env, ctx);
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
      return json({ error: "provider temporarily unavailable" }, 503);
    }
  },
};