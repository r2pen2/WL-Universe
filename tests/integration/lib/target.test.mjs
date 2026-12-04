// Unit tests for the integration helpers (WL-33): target parsing, the PR prefix, cleanup, and the
// /wl-config.js parser. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { target, parseUrls, appUrl, defer, runDeferred } from "./target.mjs";
import { parseWlConfig } from "./services.mjs";

test("target: pr needs a PR number and gets the prefix", () => {
  const t = target({ SDET_TARGET: "pr", SDET_PR: "135", SDET_RUN_ID: "sdet-1-1", SDET_URLS: '{"wl-events":"https://pr-135-wl-events.joed.dev/"}' });
  assert.deepEqual([t.kind, t.pr, t.prefix, t.runId], ["pr", "135", "qa-pr-135-", "sdet-1-1"]);
  assert.equal(appUrl(t, "wl-events"), "https://pr-135-wl-events.joed.dev");
  assert.equal(appUrl(t, "room01890"), "https://pr-135-room01890.joed.dev");
  assert.throws(() => target({ SDET_TARGET: "pr" }), /SDET_PR/);
  assert.throws(() => target({ SDET_TARGET: "pr", SDET_PR: "12a" }), /SDET_PR/);
  assert.throws(() => target({ SDET_TARGET: "staging" }), /pr" or "prod/);
  assert.equal(target({}).configured, false);
  assert.equal(target({ SDET_TARGET: "prod" }).prefix, "");
  assert.equal(appUrl(target({ SDET_TARGET: "prod" }), "wl-events"), "https://wl-events.joed.dev");
});

test("target: urls accept {app:url} and [{app,url}]", () => {
  assert.deepEqual(parseUrls('[{"app":"a","url":"https://a/"},{"app":"b","url":"https://b"}]'), { a: "https://a", b: "https://b" });
  assert.deepEqual(parseUrls('{"a":"https://a"}'), { a: "https://a" });
  assert.deepEqual(parseUrls(""), {});
});

test("target: deferred cleanup runs last-first and survives failures", async () => {
  const order = [];
  defer("one", () => order.push(1));
  defer("boom", () => {
    throw new Error("nope");
  });
  defer("three", () => order.push(3));
  const failures = await runDeferred(() => {});
  assert.deepEqual(order, [3, 1]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].label, "boom");
});

test("services: reads a service's config from /wl-config.js", () => {
  const js =
    'window.__WL_CMS__={url:"https://pr-1-wl-cms.joed.dev",apiKey:"qa-not-for-production",site:"room01890"};\n' +
    'window.__WL_EVENTS__={url:"https://pr-1-wl-events.joed.dev",site:"room01890"};';
  assert.deepEqual(parseWlConfig(js, "WL_CMS"), { url: "https://pr-1-wl-cms.joed.dev", apiKey: "qa-not-for-production", site: "room01890" });
  assert.deepEqual(parseWlConfig(js, "WL_EVENTS"), { url: "https://pr-1-wl-events.joed.dev", site: "room01890" });
  assert.equal(parseWlConfig(js, "WL_AUTH"), null);
});
