// Node adapter for the FreeFLAC Mochy web module (worker.mjs).
// Maps plain Node HTTP requests onto the Worker's `fetch` handler.
// Run:  PORT=3000 MONO_SERVERS="https://a,https://b" node server.mjs
import handler from "./worker.mjs";
import http from "node:http";

const PORT = Number(process.env.PORT || 3000);
const env = { ...process.env };

const server = http.createServer(async (req, res) => {
  try {
    const request = new Request(`http://127.0.0.1:${PORT}${req.url}`, {
      method: req.method,
      headers: req.headers,
    });
    const response = await handler.fetch(request, env);
    const headers = {};
    response.headers.forEach((v, k) => { headers[k] = v; });
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String((e && e.message) || e) }));
  }
});

server.listen(PORT, "127.0.0.1", () =>
  console.log(`freeflac listening on 127.0.0.1:${PORT}`)
);
