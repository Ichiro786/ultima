// Qobuz community instances provider — REMOVED from worker.js on 2026-12-04
// at Arshaan's request ("remove qobuz instances with muzo").
// Reason: no live free instance exists; every known one is dead or 401, and
// Qobuz has banned Qobuz-DL accounts since Oct 2025. Muzo replaces it as the
// mainstream provider. Kept here so it can be restored if a live instance
// ever appears: wire the URL into QOBUZ_INSTANCES and re-add the fan-out,
// inlining, mapping and /stream branches shown in the original worker.js.
//
// Protocol (Qobuz-DL / ArchiveTune):
//   GET {i}/api/get-music?q=&offset=0        -> Qobuz-shaped { tracks: { items } }
//   GET {i}/api/download-music?track_id=&quality= -> { url, mime_type, sample }
// ID scheme was f1:q:<instIdx>:<x>:<trackId>.

function normQobuzItem(t) {
  if (t.id == null || !t.title) return null;
  const performer = (t.performer && t.performer.name) || (t.artist && t.artist.name) || "";
  return { id: String(t.id), title: t.title, artist: performer,
           album: (t.album && t.album.title) || null,
           duration: t.duration || null, isrc: t.isrc || null };
}

async function searchInstance(inst, q) {
  if (cooled(inst)) return [];
  try {
    const r = await get(`${inst}/api/get-music?q=${encodeURIComponent(q)}&offset=0`);
    if (!r.ok || !r.body) { markDown(inst); return []; }
    const items = (r.body.tracks && r.body.tracks.items)
      || (r.body.data && r.body.data.tracks && r.body.data.tracks.items) || [];
    if (!items.length) return [];
    markUp(inst);
    return items.map(normQobuzItem).filter(Boolean)
      .map((t) => ({ ...t, _src: "qobuz", _server: inst }));
  } catch { markDown(inst); return []; }
}

async function instanceStreamUrl(inst, trackId, quality) {
  const chain = quality === "high" ? [5] : [27, 7, 6];
  for (const fid of chain) {
    try {
      const r = await get(`${inst}/api/download-music?track_id=${encodeURIComponent(trackId)}&quality=${fid}`,
        { timeoutMs: 10000 });
      if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("http") && !r.body.sample) {
        markUp(inst);
        return { url: r.body.url, formatId: fid };
      }
    } catch { /* next format */ }
  }
  markDown(inst);
  return null;
}
