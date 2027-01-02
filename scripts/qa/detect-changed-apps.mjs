#!/usr/bin/env node
/**
 * Detect which apps changed between two git refs.
 *
 *   node scripts/qa/detect-changed-apps.mjs --base origin/main --head HEAD
 *   node scripts/qa/detect-changed-apps.mjs --base SHA1 --head SHA2 --json
 *   node scripts/qa/detect-changed-apps.mjs --base SHA1 --head SHA2 --scope publish --json
 *
 * Rules:
 *   - deploy/compose/<app>.yml → that app
 *   - deploy/dns/sites/<app>.json → that app (inbound mail DNS)
 *   - packages/web-legos/** → all SPA apps (+ storybook)
 *   - tools/storybook/**, packages/<site>/client/{src,public,index.html} → storybook
 *   - scripts/vite/** (the shared Vite config) → all SPA apps (+ storybook)
 *   - packages/server-legos/ CMS modules (siteText/Images/Models, cmsCollections)
 *     → SPA apps with cms: true only
 *   - other packages/server-legos/** → all SPA apps
 *   - scripts/docs/** or packages/docs/** → docs (publish scope)
 *   - deploy/docker/node-react-express.Dockerfile → Node SPA apps (CRM, joe, admin)
 *   - deploy/docker/spa-static.Dockerfile, spa-entrypoint.sh, spa-nginx.conf → static CMS SPA apps
 *   - a Dockerfile only some apps use (apps.mjs `dockerfile`, e.g. wl-events.Dockerfile) → those apps
 *   - a file in an app's apps.mjs `watch` list → that app too (wl-events: the shared files it loads)
 *   - deploy/docker/node-express.Dockerfile → express microservices
 *   - deploy/docker/docs-static.Dockerfile → docs
 *   - deploy/billing/** → site-billing
 *   - scripts/billing/** → site-billing
 *   - root package-lock / package.json / sync script → all apps in scope
 *   - express microservices only when their own paths (or shared docker) change
 *   - qa scope only: wl-events → the sites that sell through it (apps.mjs `events`), since the
 *     integration suites reach the preview through the site
 *
 * --scope qa      (default): SPA + express microservices
 * --scope publish: SPA + express + docs
 */
import { execFileSync } from "node:child_process";
import {
  ALL_APPS,
  APP_BY_NAME,
  EXPRESS_APPS,
  PUBLISH_APPS,
  SPA_APPS,
  cmsQaApps,
} from "./apps.mjs";

/** Server-Legos files that only affect marketing CMS SPAs. */
function isServerLegosCmsOnly(file) {
  if (!file.startsWith("packages/server-legos/")) return false;
  const base = file.slice("packages/server-legos/".length);
  return (
    base === "cmsCollections.js" ||
    /^siteText(V2)?\.js$/.test(base) ||
    /^siteImages(V2)?\.js$/.test(base) ||
    /^siteModels(V2)?\.js$/.test(base)
  );
}

function parseArgs(argv) {
  const args = { base: null, head: "HEAD", json: false, scope: "qa" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (a === "--head" && argv[i + 1]) args.head = argv[++i];
    else if (a === "--scope" && argv[i + 1]) args.scope = argv[++i];
    else if (a === "--json") args.json = true;
  }
  if (!args.base) throw new Error("--base <ref> is required");
  if (args.scope !== "qa" && args.scope !== "publish") {
    throw new Error('--scope must be "qa" or "publish"');
  }
  return args;
}

function catalogFor(scope) {
  return scope === "publish" ? PUBLISH_APPS : ALL_APPS;
}

function changedFiles(base, head) {
  const out = execFileSync(
    "git",
    ["diff", "--name-only", `${base}...${head}`],
    { encoding: "utf8" },
  );
  return out
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function detect(files, catalog, scope) {
  const selected = new Set();
  let sharedLibs = false;
  let cmsLibsOnly = false;
  let allSpaDocker = false;
  let allCatalogDocker = false;
  const known = new Set(catalog.map((a) => a.app));

  for (const file of files) {
    // Apps that load a few shared files directly (apps.mjs `watch`), on top of the rules below.
    for (const a of catalog) {
      if (a.watch?.some((w) => file === w || (w.endsWith("/") && file.startsWith(w)))) selected.add(a.app);
    }
    // The component catalog renders web-legos and every site's client source.
    if (
      known.has("storybook") &&
      (file.startsWith("tools/storybook/") ||
        file.startsWith("deploy/docker/storybook") ||
        file.startsWith("packages/web-legos/") ||
        file.startsWith("scripts/vite/") ||
        /^packages\/[^/]+\/client\/((src|public)\/|index\.html$)/.test(file))
    ) {
      selected.add("storybook");
      if (file.startsWith("tools/storybook/") || file.startsWith("deploy/docker/storybook")) continue;
    }
    if (file.startsWith("packages/web-legos/") || file.startsWith("scripts/vite/")) {
      // web-legos is in every site; scripts/vite is the config every site builds with.
      sharedLibs = true;
      continue;
    }
    if (file.startsWith("packages/server-legos/")) {
      if (isServerLegosCmsOnly(file)) {
        cmsLibsOnly = true;
      } else {
        // Auth, mail, health, etc. — keep rebuilding every SPA.
        sharedLibs = true;
      }
      continue;
    }
    if (
      file === "package-lock.json" ||
      file === "package.json" ||
      file === "scripts/sync-local-packages.mjs"
    ) {
      allCatalogDocker = true;
      continue;
    }
    if (file === "deploy/docker/node-react-express.Dockerfile") {
      for (const a of SPA_APPS) {
        if (a.kind === "spa" && known.has(a.app)) selected.add(a.app);
      }
      continue;
    }
    if (
      file === "deploy/docker/spa-static.Dockerfile" ||
      file === "deploy/docker/spa-entrypoint.sh" ||
      file === "deploy/docker/spa-nginx.conf"
    ) {
      for (const a of SPA_APPS) {
        if (a.kind === "spa-static" && known.has(a.app)) selected.add(a.app);
      }
      continue;
    }
    if (file === "deploy/docker/node-express.Dockerfile") {
      for (const a of EXPRESS_APPS) {
        if (known.has(a.app)) selected.add(a.app);
      }
      continue;
    }
    if (file === "deploy/docker/docs-static.Dockerfile") {
      if (known.has("docs")) selected.add("docs");
      continue;
    }
    const dockerUsers = catalog.filter((a) => a.dockerfile === file);
    if (dockerUsers.length) {
      for (const a of dockerUsers) selected.add(a.app);
      continue;
    }
    if (file.startsWith("deploy/docker/")) {
      // Unknown shared docker path — rebuild everything in scope.
      allCatalogDocker = true;
      continue;
    }
    if (
      (file.startsWith("deploy/billing/") ||
        file.startsWith("scripts/billing/")) &&
      known.has("site-billing")
    ) {
      selected.add("site-billing");
      continue;
    }
    if (file.startsWith("scripts/docs/") && known.has("docs")) {
      selected.add("docs");
      continue;
    }

    const pkg = file.match(/^packages\/([^/]+)\//);
    if (pkg) {
      const name = pkg[1];
      if (known.has(name) && APP_BY_NAME[name]) selected.add(name);
      continue;
    }

    const compose = file.match(
      /^deploy\/compose\/([^/]+)\.(yml|env\.example)$/,
    );
    if (compose && known.has(compose[1]) && APP_BY_NAME[compose[1]]) {
      selected.add(compose[1]);
      continue;
    }

    // Per-app inbound mail DNS config
    const mailSite = file.match(/^deploy\/dns\/sites\/([^/]+)\.json$/);
    if (mailSite && known.has(mailSite[1]) && APP_BY_NAME[mailSite[1]]) {
      selected.add(mailSite[1]);
    }
  }

  if (sharedLibs || allSpaDocker) {
    for (const a of SPA_APPS) {
      if (known.has(a.app)) selected.add(a.app);
    }
  } else if (cmsLibsOnly) {
    for (const app of cmsQaApps()) {
      if (known.has(app)) selected.add(app);
    }
  }
  if (allCatalogDocker) {
    for (const a of catalog) selected.add(a.app);
  }

  // A preview of wl-events alone has no site in front of it, and tests/integration reads the site's
  // /wl-config.js. Production keeps deploying only what changed.
  if (scope === "qa" && selected.has("wl-events")) {
    for (const a of SPA_APPS) {
      if (a.events) selected.add(a.app);
    }
  }

  return catalog.map((a) => a.app).filter((name) => selected.has(name));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalog = catalogFor(args.scope);
  const files = changedFiles(args.base, args.head);
  const apps = detect(files, catalog, args.scope);
  if (args.json) {
    console.log(
      JSON.stringify({
        apps,
        files,
        base: args.base,
        head: args.head,
        scope: args.scope,
      }),
    );
  } else {
    console.log(apps.join("\n"));
  }
}

main();
