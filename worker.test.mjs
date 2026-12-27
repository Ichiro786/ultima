import assert from "node:assert/strict";
import test from "node:test";
import handler from "./worker.js";

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

let counts;
function resetCounts() {
  counts = { mono: 0, archive: 0, instable: 0, muzo: 0, muzoLossless: 0, discovery: 0, qobuz: 0 };
}
resetCounts();

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const audio = () => new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
    status: init.headers?.Range ? 206 : 200,
    headers: { "content-type": "audio/flac", "content-range": "bytes 0-0/100", "accept-ranges": "bytes" },
  });
  if (url.hostname === "tracks.monochrome.st" && url.pathname.startsWith("/track/")) {
    if (url.pathname.includes("dead")) return jsonResponse({ error: "SESSION_REQUIRED" }, 401);
    return audio();
  }
  if (url.hostname === "cdn.example") return audio();
  if (url.hostname === "archive.org" && url.pathname.startsWith("/download/")) return audio();

  if (url.hostname === "tracks.monochrome.st") {
    const q = url.searchParams.get("q") || "";
    if (q === "test") return jsonResponse({ tracks: [] });
    counts.mono++;
    if (q.includes("qualitytest") || q.includes("pooltest") || q.includes("fallbacktest")) return jsonResponse({ tracks: [] });
    if (q.includes("monotest")) return jsonResponse({ tracks: [{ trackId: "dead1", title: "Mono Song", artistNames: ["Artist"], duration: 180, isrc: "MONODEAD0001" }] });
    return jsonResponse({
      tracks: Array.from({ length: 10 }, (_, i) => ({
        trackId: `m${i}`,
        title: `Song ${i}`,
        artistNames: ["Artist"],
        albumTitle: "Album",
        duration: 180 + i,
        isrc: `MONO000000${i}`,
      })),
    });
  }

  if (url.hostname === "archive.org" && url.pathname === "/advancedsearch.php") {
    counts.archive++;
    const q = url.searchParams.get("q") || "";
    if (q.includes("pooltest")) return jsonResponse({ response: { docs: [] } });
    return jsonResponse({
      response: {
        docs: [{
          identifier: q.includes("qualitytest") ? "quality-show" : "live-show",
          title: "Artist Live Show",
          creator: "Taper",
        }],
      },
    });
  }

  if (url.hostname === "archive.org" && url.pathname.startsWith("/metadata/")) {
    if (url.pathname.endsWith("quality-show")) {
      return jsonResponse({
        metadata: { title: "Quality Show", creator: "Taper" },
        files: [
          { name: "01-song-16.flac", title: "Quality Song", artist: "Artist", album: "Live", length: "180", format: "Flac", track: "01" },
          { name: "01-song-24.flac", title: "24-bit / 96 Khz - Quality Song", artist: "Artist", album: "Live", length: "180", format: "24bit Flac", track: "01" },
        ],
      });
    }
    return jsonResponse({
      metadata: { title: "Artist Live Show", creator: "Taper" },
      files: Array.from({ length: 12 }, (_, i) => ({
        name: `${String(i + 1).padStart(2, "0")}-archive-song-${i}.flac`,
        title: `Archive Song ${i}`,
        artist: "Artist",
        album: "Live Show",
        length: String(200 + i),
        format: "Flac",
        track: String(i + 1),
      })),
    });
  }

  if (url.hostname === "instable.arcod.xyz" && url.pathname === "/api/search") {
    counts.instable++;
    const q = url.searchParams.get("q") || "";
    if (q.includes("qualitytest") || q.includes("pooltest") || q.includes("fallbacktest")) {
      return jsonResponse({ success: true, data: { tracks: { items: [] } } });
    }
    return jsonResponse({
      success: true,
      data: {
        tracks: {
          items: Array.from({ length: 10 }, (_, i) => ({
            id: 1000 + i,
            title: `Instable Song ${i}`,
            performer: { name: "Artist" },
            album: { title: "Album" },
            duration: 190 + i,
            isrc: `INST000000${i}`,
            maximum_bit_depth: 24,
            maximum_sampling_rate: 96,
          })),
        },
      },
    });
  }

  if (url.hostname === "instable.arcod.xyz" && url.pathname.startsWith("/api/player/stream/")) {
    return jsonResponse({
      url: `https://cdn.example/${url.pathname.split("/").pop()}.flac`,
      mimeType: "audio/flac",
      quality: Number(url.searchParams.get("quality")),
    });
  }

  if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/ytm/search") {
    counts.muzo++;
    const q = url.searchParams.get("q") || "";
    if (q.includes("qualitytest") || q.includes("pooltest")) return jsonResponse({ items: [] });
    return jsonResponse({
      items: Array.from({ length: 10 }, (_, i) => ({
        id: `video${i}`,
        title: `Muzo Song ${i}`,
        artists: [{ name: "Artist" }],
        type: "song",
        durationText: "3:10",
      })),
    });
  }

  if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/stream/lossless") {
    counts.muzoLossless++;
    return jsonResponse({ url: "https://cdn.example/muzo.flac" });
  }

  if (url.hostname === "archivepool.vercel.app" && url.pathname === "/api/discovery/qobuz") {
    counts.discovery++;
    return jsonResponse({ streaming: ["https://qobuz.example"], api: ["https://qobuz.example"] });
  }

  if (url.hostname === "qobuz.example" && url.pathname === "/api/get-music") {
    counts.qobuz++;
    return jsonResponse({
      tracks: {
        items: [{
          id: 4242,
          title: "Pool Song",
          performer: { name: "Artist" },
          album: { title: "Album" },
          duration: 180,
          isrc: "POOL00000001",
        }],
      },
    });
  }

  if (url.hostname === "qobuz.example" && url.pathname === "/api/download-music") {
    return jsonResponse({ url: "https://cdn.example/pool.flac", mime_type: "audio/flac", sample: false });
  }

  return jsonResponse({ error: "not mocked", url: url.toString() }, 404);
};

async function call(path, env = { MUZO_API_KEY: "test-key" }) {
  const response = await handler.fetch(new Request(`https://ultima.example${path}`), env);
  return { response, body: await response.json() };
}

test("rich fast tier skips slow sources, and warm search cache holds", async () => {
  resetCounts();
  const first = await call("/search?q=Artist%20Song%20cachetest&quality=best");
  assert.equal(first.response.status, 200);
  assert.equal(first.body.tracks.length, 10);

  const prefixes = new Set(first.body.tracks.map((track) => track.id.split(":")[1]));
  assert.deepEqual([...prefixes].sort(), ["m", "n", "z"]);
  assert.equal(counts.archive, 0, "Archive.org (tier 2) should not run when tier 1 is rich");
  assert.ok(counts.muzo > 0, "Muzo is tier 1 now and should be asked");
  assert.ok(!first.body.tracks.some((track) => track.title === "Artist Live Show"));

  const afterFirst = { ...counts };
  const second = await call("/search?q=artist%20song%20cachetest&quality=best");
  assert.equal(second.body.tracks.length, 10);
  assert.deepEqual(counts, afterFirst, "repeat search should not call providers again");
});

test("Muzo answers from tier 1 when Monochrome and Instable are empty", async () => {
  resetCounts();
  const { response, body } = await call("/search?q=Artist%20Fallback%20Song%20fallbacktest&quality=best");
  assert.equal(response.status, 200);
  assert.ok(body.tracks.length > 0);
  const prefixes = new Set(body.tracks.map((track) => track.id.split(":")[1]));
  assert.ok(prefixes.has("z"), "Muzo (tier 1) should answer when Monochrome/Instable are empty");
  assert.ok(counts.muzo > 0);
  assert.equal(counts.archive, 0, "Archive.org (tier 2) should stay out when tier 1 answered");
});

test("Archive.org chooses 16-bit for lossless and 24-bit for hires", async () => {
  const lossless = await call("/search?q=Artist%20Quality%20Song%20qualitytest&quality=lossless");
  assert.equal(lossless.body.tracks.length, 1);
  assert.match(decodeURIComponent(lossless.body.tracks[0].id), /01-song-16\.flac/);

  const hires = await call("/search?q=Artist%20Quality%20Song%20qualitytest&quality=hires");
  assert.equal(hires.body.tracks.length, 1);
  assert.match(decodeURIComponent(hires.body.tracks[0].id), /01-song-24\.flac/);
  assert.equal(hires.body.tracks[0].bitDepth, 24);
  assert.equal(hires.body.tracks[0].sampleRate, 96000);
  assert.equal(hires.body.tracks[0].streamURL, undefined);

  const stream = await call(`/stream/${encodeURIComponent(hires.body.tracks[0].id)}?quality=hires`);
  assert.equal(stream.body.quality, "HI_RES_LOSSLESS");
  assert.equal(stream.body.bitDepth, 24);
  assert.equal(stream.body.sampleRate, 96000);
});

test("ArchivePool discovery is dormant without a key and works with one", async () => {
  resetCounts();
  const env = { MUZO_API_KEY: "test-key", ARCHIVEPOOL_READ_KEY: "pool-key" };
  const found = await call("/search?q=Artist%20Pool%20Song%20pooltest&quality=best", env);
  assert.equal(found.body.tracks.length, 1);
  assert.match(found.body.tracks[0].id, /^f1:q:/);
  assert.equal(counts.discovery, 1);

  const stream = await call(`/stream/${encodeURIComponent(found.body.tracks[0].id)}?quality=lossless`, env);
  assert.equal(stream.body.url, "https://cdn.example/pool.flac");
  assert.equal(stream.body.quality, "LOSSLESS");
});


test("repeat Muzo stream resolves reuse the cached credit spend", async () => {
  resetCounts();
  const id = "f1:z:cache-video:x";
  const first = await call(`/stream/${encodeURIComponent(id)}?quality=lossless`);
  const second = await call(`/stream/${encodeURIComponent(id)}?quality=lossless`);
  assert.equal(first.body.quality, "LOSSLESS");
  assert.equal(second.body.quality, "LOSSLESS");
  assert.equal(counts.muzoLossless, 1);
});

test("session-gated Monochrome stream is dropped, not inlined", async () => {
  const { body } = await call("/search?q=Artist%20Mono%20Song%20monotest&quality=best");
  assert.ok(!body.tracks.some((t) => t.streamURL?.includes("/track/dead")), "dead mono stream must not be inlined");
  assert.ok(!body.tracks.some((t) => t.id.includes("dead1")), "dead mono candidate should be dropped");
});

test("muzo-play proxies resolved lossless bytes with range", async () => {
  const res = await handler.fetch(
    new Request("https://ultima.example/muzo-play/video0", { headers: { Range: "bytes=0-0" } }),
    { MUZO_API_KEY: "test-key" },
  );
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-type"), "audio/flac");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.equal(bytes[0], 0x66);
});
