import http from "node:http";

/** Starts an Express app (or any handler) on a free port. Returns { url, close }. */
export async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

/** A fake site-mail: records each /v1/send body; `state.fail` makes it answer 500, or a function of the body decides. */
export async function fakeSiteMail() {
  const sent = [];
  const state = { fail: false };
  const srv = await listen((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (typeof state.fail === "function" ? state.fail(JSON.parse(raw)) : state.fail) {
        res.writeHead(500).end("down");
        return;
      }
      sent.push({ auth: req.headers.authorization, path: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    });
  });
  return { ...srv, sent, state };
}
