// Mochy web module: unofficial Qobuz source (personal use).
//
// One Cloudflare Worker that speaks Mochy's web-module protocol on one side
// (/manifest.json, /search, /stream) and Qobuz's API as an unofficial client
// on the other. Inspired by ArchiveTune's QobuzAudioProvider: signed requests
// (MD5), format fallback chain, credential re-scrape on signature failure.
//
// Needs a paid Qobuz account (Studio or better for hi-res). Your user token
// lives in a Worker secret, never in the code or the manifest.
//
// Secrets (wrangler secret put ...):
//   QOBUZ_AUTH_TOKEN   your Qobuz user_auth_token (required)
//   QOBUZ_USER_ID      your Qobuz user id (optional)
//   QOBUZ_APP_ID       override the scraped app_id (optional)
//   QOBUZ_APP_SECRET   override the scraped app_secret (optional)

const QOBUZ_API = "https://www.qobuz.com/api.json/0.2";
const MODULE_VERSION = "1.0.0";

// format_id -> what Mochy gets told
const FORMATS = {
  27: { label: "HI_RES_LOSSLESS", codec: "flac", file: "flac" },
  7:  { label: "HI_RES",          codec: "flac", file: "flac" },
  6:  { label: "LOSSLESS",        codec: "flac", file: "flac" },
  5:  { label: "HIGH",            codec: "mp3",  file: "mp3"  },
};

// quality param -> format_ids to try, best first
function qualityChain(quality) {
  const q = String(quality || "best").toLowerCase();
  if (q.includes("27") || q === "hires" || q === "hi_res_lossless") return [27, 7, 6];
  if (q === "lossless" || q === "6" || q === "flac") return [6, 7, 27];
  if (q === "high" || q === "5" || q === "320" || q === "low") return [5];
  return [27, 7, 6, 5]; // "best" and anything unknown
}

// ---------- tiny helpers ----------

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

// MD5, hex. Tries SubtleCrypto first (Workers have it), falls back to pure JS.
async function md5Hex(s) {
  try {
    const d = await crypto.subtle.digest("MD5", new TextEncoder().encode(s));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return md5js(s);
  }
}

function md5js(ascii) {
  function rotl(n, c) { return (n << c) | (n >>> (32 - c)); }
  const T = [];
  for (let i = 0; i < 64; i++) T[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const S = [7,12,17,22, 7,12,17,22, 7,12,17,22, 7,12,17,22,
             5,9,14,20, 5,9,14,20, 5,9,14,20, 5,9,14,20,
             4,11,16,23, 4,11,16,23, 4,11,16,23, 4,11,16,23,
             6,10,15,21, 6,10,15,21, 6,10,15,21, 6,10,15,21];
  const bytes = [];
  for (let i = 0; i < ascii.length; i++) bytes.push(ascii.charCodeAt(i) & 255);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const lo = bitLen >>> 0, hi = Math.floor(bitLen / 4294967296) >>> 0;
  bytes.push(lo & 255, (lo >>> 8) & 255, (lo >>> 16) & 255, (lo >>> 24) & 255,
             hi & 255, (hi >>> 8) & 255, (hi >>> 16) & 255, (hi >>> 24) & 255);
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const M = new Array(16);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++)
      M[i] = (bytes[off + i * 4]) | (bytes[off + i * 4 + 1] << 8) |
             (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24);
    let A = a, B = b, C = c, D = d;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16)      { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D;          g = (3 * i + 5) % 16; }
      else             { F = C ^ (B | ~D);       g = (7 * i) % 16; }
      F = (F + A + T[i] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S[i])) | 0;
    }
    a = (a + A) | 0; b = (b + B) | 0; c = (c + C) | 0; d = (d + D) | 0;
  }
  return [a, b, c, d].map((x) => {
    let s = "";
    for (let i = 0; i < 4; i++) s += ((x >>> (i * 8)) & 255).toString(16).padStart(2, "0");
    return s;
  }).join("");
}

// ---------- app credentials ----------

// Scraped from Qobuz's own public web player, like QobuzApiSharp/SpotiFLAC do.
// Cached in memory for 12h; cleared and re-scraped on signature failure.
let credCache = null; // { appId, appSecret, expiresAt }

function clearCredCache() { credCache = null; }

async function scrapeQobuzCreds() {
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  const page = await (await fetch("https://open.qobuz.com/", { headers: { "User-Agent": UA } })).text();
  const scripts = [...page.matchAll(/<script[^>]+src=["']([^"']+\.js)["']/g)].map((m) => m[1]);
  // biggest bundle first: the app config usually lives in the large one
  for (const src of scripts) {
    const jsUrl = src.startsWith("http") ? src : "https://open.qobuz.com" + (src.startsWith("/") ? src : "/" + src);
    let js = "";
    try { js = await (await fetch(jsUrl, { headers: { "User-Agent": UA } })).text(); }
    catch { continue; }
    if (js.length < 50000) continue;
    const idM = js.match(/app_id["']?\s*:\s*["']?(\d{5,})["']?/) || js.match(/"app_id"\s*:\s*(\d+)/);
    const secM = js.match(/app_secret["']?\s*:\s*["']([0-9a-f]{32})["']/i) || js.match(/"secret"\s*:\s*"([0-9a-f]{32})"/i);
    if (idM && secM) return { appId: idM[1], appSecret: secM[1] };
  }
  throw new Error("could not scrape app credentials from open.qobuz.com bundle");
}

async function getAppCreds(env) {
  if (env.QOBUZ_APP_ID && env.QOBUZ_APP_SECRET)
    return { appId: env.QOBUZ_APP_ID, appSecret: env.QOBUZ_APP_SECRET };
  if (credCache && Date.now() < credCache.expiresAt) return credCache;
  const creds = await scrapeQobuzCreds();
  credCache = { ...creds, expiresAt: Date.now() + 12 * 3600 * 1000 };
  return credCache;
}

// ---------- Qobuz API ----------

async function qobuz(path, params, env, { signed = false, timeoutMs = 8000 } = {}) {
  const { appId, appSecret } = await getAppCreds(env);
  const q = { ...params };
  if (signed) {
    const ts = Math.floor(Date.now() / 1000);
    const keys = Object.keys(q).sort();
    let base = path.replace(/\//g, "");
    for (const k of keys) base += k + q[k];
    base += ts + appSecret;
    q.request_ts = ts;
    q.request_sig = await md5Hex(base);
  }
  q.app_id = appId;
  const url = new URL(QOBUZ_API + path);
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, String(v));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mochy-Qobuz/1.0",
        "Accept": "application/json",
        "X-App-Id": appId,
        "X-User-Auth-Token": env.QOBUZ_AUTH_TOKEN || "",
      },
    });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: r.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

// getFileUrl with format fallback; re-scrapes creds once on signature failure
async function resolveStream(trackId, chain, env, rescraped = false) {
  for (const fid of chain) {
    const r = await qobuz(
      "/track/getFileUrl",
      { track_id: trackId, format_id: fid, intent: "stream" },
      env, { signed: true }
    );
    const low = (r.text || "").toLowerCase();
    if ((low.includes("invalid request signature") || r.status === 401) && !rescraped) {
      clearCredCache();
      return resolveStream(trackId, chain, env, true);
    }
    if (r.body && typeof r.body.url === "string" && r.body.url.startsWith("http") && !r.body.sample) {
      return { url: r.body.url, formatId: fid, meta: r.body };
    }
    // otherwise: try next format (preview-only, missing, gone)
  }
  return null;
}

function trackToResult(item, streamUrl) {
  const performer = item.performer && item.performer.name
    ? item.performer.name
    : (item.artist && item.artist.name) || "";
  const out = {
    id: String(item.id),
    title: item.title,
    artist: performer,
    album: (item.album && item.album.title) || null,
    duration: item.duration || null, // seconds, as Mochy expects
    isrc: item.isrc || null,
  };
  if (streamUrl) out.streamURL = streamUrl;
  return out;
}

// ---------- Mochy web-module endpoints ----------

function manifest() {
  return json({
    id: "qobuz-personal",
    name: "Qobuz",
    version: MODULE_VERSION,
    description: "Your Qobuz library in FLAC, up to 24-bit/192kHz (personal account)",
    author: "you",
    resources: ["search", "stream"],
    settings: [
      { key: "quality", default: "best", options: ["best", "hires", "lossless", "high"] },
    ],
  });
}

async function handleSearch(url, env) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ tracks: [] });
  if (!env.QOBUZ_AUTH_TOKEN)
    return json({ error: "QOBUZ_AUTH_TOKEN not set on the Worker" }, 503);
  const quality = url.searchParams.get("quality") || "best";
  const chain = qualityChain(quality);

  const res = await qobuz("/track/search", { query: q, limit: 10, offset: 0 }, env);
  if (res.status === 401 || res.status === 403)
    return json({ error: "Qobuz rejected the token; refresh QOBUZ_AUTH_TOKEN" }, 503);
  const items = (res.body && res.body.tracks && res.body.tracks.items) || [];

  // resolve direct stream URLs for the top candidates in parallel, so Mochy
  // can skip its /stream call entirely (fastest playback start)
  const top = items.slice(0, 4);
  const settled = await Promise.allSettled(top.map((it) => resolveStream(String(it.id), chain, env)));
  const streamById = {};
  top.forEach((it, i) => {
    if (settled[i].status === "fulfilled" && settled[i].value)
      streamById[String(it.id)] = settled[i].value.url;
  });

  return json({ tracks: items.slice(0, 10).map((it) => trackToResult(it, streamById[String(it.id)])) });
}

async function handleStream(trackId, url, env) {
  if (!env.QOBUZ_AUTH_TOKEN)
    return json({ error: "QOBUZ_AUTH_TOKEN not set on the Worker" }, 503);
  const quality = url.searchParams.get("quality") || "best";
  const found = await resolveStream(trackId, qualityChain(quality), env);
  if (!found) return json({ error: "not found" }, 404);
  const f = FORMATS[found.formatId];

  let sampleRate = found.meta.sampling_rate || null;
  let bitDepth = found.meta.bit_depth || null;
  if (!sampleRate) {
    // fall back to track metadata (maximum_sampling_rate is in kHz)
    const t = await qobuz("/track/get", { track_id: trackId }, env);
    const khz = t.body && (t.body.maximum_sampling_rate || (t.body.album && t.body.album.maximum_sampling_rate));
    if (khz) sampleRate = Math.round(Number(khz) * 1000);
    const bd = t.body && (t.body.maximum_bit_depth || (t.body.album && t.body.album.maximum_bit_depth));
    if (bd) bitDepth = Number(bd);
  }

  const out = {
    url: found.url,
    format: f.file,          // "flac" plays as one file; "mp3" likewise
    codec: f.codec,           // shown on the player's format badge
    quality: f.label,
  };
  if (sampleRate) out.sampleRate = sampleRate;
  if (bitDepth) out.bitDepth = bitDepth;
  return out && json(out);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === "/manifest.json" || p === "/manifest") return manifest();
      if (p === "/search") return await handleSearch(url, env);
      const m = p.match(/^\/stream\/(.+)$/);
      if (m) return await handleStream(decodeURIComponent(m[1]), url, env);
      if (p === "/" || p === "/health")
        return json({ ok: true, module: "qobuz-personal", version: MODULE_VERSION,
                      authenticated: Boolean(env.QOBUZ_AUTH_TOKEN) });
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 503);
    }
  },
};
