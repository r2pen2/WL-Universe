const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { createSignInEventsRouter, LIMIT_PER_MINUTE } = require("./signInEvents");

async function withServer(fn) {
  const logs = [];
  const log = (level) => (message, fields) => logs.push({ level, message, ...JSON.parse(JSON.stringify(fields)) });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.wlSite = { slug: "nicole-levin" }; next(); });
  app.use("/", createSignInEventsRouter({ logger: { info: log("info"), warn: log("warn") }, now: () => 1e6 }));
  const server = app.listen(0);
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "TestBrowser" },
    body: JSON.stringify(body),
  });
  try { await fn(post, logs); } finally { server.close(); }
}

test("a failed sign-in is logged as a warning with its code, site and browser", () => withServer(async (post, logs) => {
  assert.equal((await post({ outcome: "failed", attempt: "a1", code: "auth/popup-closed-by-user", junk: "x" })).status, 204);
  assert.deepEqual(logs, [{
    level: "warn", message: "sign_in_failed", site: "nicole-levin", attempt: "a1", code: "auth/popup-closed-by-user", userAgent: "TestBrowser",
  }]);
}));

test("signing in without edit access is a warning; an admin's is info", () => withServer(async (post, logs) => {
  await post({ outcome: "signed_in", email: "pat@example.com", uid: "u1", admin: false });
  await post({ outcome: "signed_in", email: "sam@example.com", uid: "u2", admin: true });
  assert.deepEqual(logs.map((l) => [l.level, l.email, l.admin]), [["warn", "pat@example.com", false], ["info", "sam@example.com", true]]);
}));

test("unknown outcomes are refused, long values cut, and floods limited", () => withServer(async (post, logs) => {
  assert.equal((await post({ outcome: "constructor" })).status, 400);
  await post({ outcome: "failed", code: "x".repeat(5000) });
  assert.equal(logs[0].code.length, 100);
  for (let i = 1; i < LIMIT_PER_MINUTE; i += 1) await post({ outcome: "started" });
  assert.equal((await post({ outcome: "started" })).status, 429);
  assert.equal(logs.length, LIMIT_PER_MINUTE);
}));

test("the logger sends OTLP to the collector, and survives it being down", async () => {
  const logger = require("../lib/logger");
  const received = new Promise((resolve) => {
    const collector = http.createServer((req, res) => {
      let data = "";
      req.on("data", (d) => { data += d; });
      req.on("end", () => { res.end("{}"); collector.close(); resolve({ url: req.url, body: JSON.parse(data) }); });
    }).listen(0, () => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.address().port}`;
      logger.warn("sign_in_failed", { site: "nicole-levin", code: "auth/x", email: undefined });
    });
  });
  const { url, body } = await received;
  assert.equal(url, "/v1/logs");
  const { resource, scopeLogs } = body.resourceLogs[0];
  assert.equal(resource.attributes[0].value.stringValue, "wl-auth");
  const record = scopeLogs[0].logRecords[0];
  assert.equal(record.body.stringValue, "sign_in_failed");
  assert.match(record.timeUnixNano, /^\d{19}$/);
  assert.deepEqual(record.attributes.map((a) => a.key), ["site", "code"]);

  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:1";
  logger.info("still_fine");
  await new Promise((r) => setTimeout(r, 100));
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
});
