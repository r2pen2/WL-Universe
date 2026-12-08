import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every client site we deploy (packages/<app>/client with a deploy/compose/<app>.yml) must be in the
// billing catalog, so it shows on billing.joed.dev/admin even before it pays (room01890 was missing).
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function deployedSites() {
  return fs
    .readdirSync(path.join(repoRoot, "packages"))
    .filter((app) => fs.existsSync(path.join(repoRoot, "packages", app, "client")))
    .filter((app) => fs.existsSync(path.join(repoRoot, "deploy/compose", `${app}.yml`)))
    .sort();
}

for (const file of ["deploy/billing/sites.json", "packages/site-billing/data/sites.json"]) {
  test(`${file} lists every deployed client site`, () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8"));
    const listed = new Set(catalog.sites.map((s) => s.composeApp || s.id));
    const missing = deployedSites().filter((app) => !listed.has(app));
    assert.deepEqual(missing, [], `add these to ${file} (billingRequired false until they sign up)`);
  });
}

test("the two catalogs list the same sites", () => {
  const ids = (f) => JSON.parse(fs.readFileSync(path.join(repoRoot, f), "utf8")).sites.map((s) => s.id);
  assert.deepEqual(ids("packages/site-billing/data/sites.json"), ids("deploy/billing/sites.json"));
});
