#!/usr/bin/env node
/**
 * Deploy ephemeral QA compose projects on glados for a PR.
 *
 *   node scripts/qa/deploy-pr.mjs --pr 42 --apps beyond-the-bell,site-mail --sha abc1234
 *
 * Requires: docker (via sudo), repo checkout, images already pushed as :pr-<n>
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_BY_NAME,
  cmsQaApps,
  qaContainerName,
  qaProjectName,
  qaUrl,
} from "./apps.mjs";
import { generateCompose } from "./generate-compose.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

const QA_ENV_DIR = "/opt/services/data/app-env/qa";
const QA_ASSETS_ROOT = "/opt/services/data/app-assets/qa";
const QA_COMPOSE_ROOT = "/opt/services/data/app-assets/qa/compose";

function parseArgs(argv) {
  const args = {
    pr: null,
    apps: [],
    sha: null,
    owner: process.env.GITHUB_REPOSITORY_OWNER || "r2pen2",
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pr" && argv[i + 1]) args.pr = String(argv[++i]);
    else if (a === "--apps" && argv[i + 1]) {
      args.apps = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--sha" && argv[i + 1]) args.sha = argv[++i];
    else if (a === "--owner" && argv[i + 1]) args.owner = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.out = argv[++i];
  }
  if (!args.pr) throw new Error("--pr is required");
  if (!args.apps.length) throw new Error("--apps is required");
  for (const app of args.apps) {
    if (!APP_BY_NAME[app]) throw new Error(`Unknown app: ${app}`);
  }
  return args;
}

function run(cmd, cmdArgs, opts = {}) {
  console.log(`+ ${cmd} ${cmdArgs.join(" ")}`);
  return execFileSync(cmd, cmdArgs, {
    stdio: "inherit",
    ...opts,
  });
}

function sh(script) {
  run("bash", ["-lc", script]);
}

function ensureQaEnv(app, pr) {
  if (APP_BY_NAME[app]?.prEnv) ensurePrEnv(app, pr);
  const dest = path.join(QA_ENV_DIR, `${app}.env`);
  const example = path.join(repoRoot, "deploy/qa/env", `${app}.env.example`);
  sh(`sudo mkdir -p ${JSON.stringify(QA_ENV_DIR)}`);
  if (fs.existsSync(dest)) {
    console.log(`env exists: ${dest}`);
    return dest;
  }
  if (!fs.existsSync(example)) {
    throw new Error(`Missing QA env stub: ${example}`);
  }
  sh(`sudo cp ${JSON.stringify(example)} ${JSON.stringify(dest)}`);
  sh(`sudo chmod 640 ${JSON.stringify(dest)}`);
  console.log(`env seeded: ${dest}`);
  return dest;
}

/**
 * The PR's own env file for a `prEnv` app (generate-compose lists it after the shared one). The QA
 * deploy's Stripe test settings steps normally write it first (scripts/qa/wl-events-qa-env.mjs,
 * site-billing-qa-env.mjs); an empty one keeps compose from failing when they didn't run.
 */
function ensurePrEnv(app, pr) {
  const file = path.join(QA_ENV_DIR, `pr-${pr}`, `${app}.env`);
  sh(
    `sudo mkdir -p ${JSON.stringify(path.dirname(file))} && sudo chmod 700 ${JSON.stringify(path.dirname(file))} && ` +
      `if ! sudo test -f ${JSON.stringify(file)}; then sudo sh -c 'umask 077; : > ${file}'; echo "empty PR env created: ${file}"; fi`,
  );
}

function ensureAssets(pr, app) {
  const root = path.join(QA_ASSETS_ROOT, `pr-${pr}`, app);
  const entry = APP_BY_NAME[app];
  sh(`sudo mkdir -p ${JSON.stringify(root)}`);
  if (entry.kind === "spa") {
    // CMS apps mount prod images/static + SA read-only (see generate-compose).
    // Non-CMS SPAs still use per-PR stub assets + placeholder SA.
    if (!entry.cms) {
      sh(`sudo mkdir -p ${JSON.stringify(path.join(root, "static"))}`);
      sh(`sudo mkdir -p ${JSON.stringify(path.join(root, "images"))}`);
      const sa = path.join(root, "serviceAccountKey.json");
      const placeholderSrc = path.join(
        repoRoot,
        "deploy/qa/firebase-placeholder.json",
      );
      if (!fs.existsSync(placeholderSrc)) {
        throw new Error(`Missing ${placeholderSrc}`);
      }
      sh(
        `if [ ! -f ${JSON.stringify(sa)} ]; then sudo cp ${JSON.stringify(placeholderSrc)} ${JSON.stringify(sa)}; fi`,
      );
    }
    if (entry.extraVolumes?.includes("cal")) {
      const cal = path.join(root, "cal.json");
      const calTmp = path.join("/tmp", `qa-cal-${pr}-${app}.json`);
      fs.writeFileSync(calTmp, "{}\n");
      sh(
        `if [ ! -f ${JSON.stringify(cal)} ]; then sudo cp ${JSON.stringify(calTmp)} ${JSON.stringify(cal)}; fi`,
      );
      fs.unlinkSync(calTmp);
    }
  }
  if (app === "wl-cms") cloneCmsAssets(root);
  // spa-static: no per-site assets
  return root;
}

const PROD_CMS_ASSETS = "/opt/services/data/app-assets/wl-cms";

/**
 * The PR's wl-cms gets its own copy of prod's CMS files (site images), next to its own copy of
 * prod's Firestore data (seedFirestore), so a preview never reads or writes prod. Real copies,
 * not hard links: a QA upload with a prod file name must not change prod's file. -n keeps files
 * the preview already has (its own uploads/edits) and adds images prod gained since the last
 * deploy. cleanup-pr.mjs deletes the copy with the rest of pr-<n>/.
 */
function cloneCmsAssets(root) {
  sh(
    `if sudo test -d ${JSON.stringify(PROD_CMS_ASSETS)}; then ` +
      `sudo cp -a -n ${JSON.stringify(PROD_CMS_ASSETS + "/.")} ${JSON.stringify(root + "/")} && ` +
      `echo "cms assets cloned: $(sudo du -sh ${JSON.stringify(root)} | cut -f1) in ${root}"; ` +
      `else echo "no prod cms assets at ${PROD_CMS_ASSETS}"; fi`,
  );
}

function seedFirestore(pr, app, owner) {
  if (!cmsQaApps().has(app)) return;
  const entry = APP_BY_NAME[app];
  // Static nginx SPAs have no Node/firebase-admin — seed via wl-cms image.
  const seedApp = entry.kind === "spa-static" ? "wl-cms" : app;
  const ownerLc = String(owner).toLowerCase();
  const prImage = `ghcr.io/${ownerLc}/wl-universe-${seedApp}:pr-${pr}`;
  const latestImage = `ghcr.io/${ownerLc}/wl-universe-${seedApp}:latest`;

  // seedApp (wl-cms) only gets a :pr-<N> tag when its own files changed in
  // this PR. If this PR didn't touch it, fall back to the published :latest
  // image rather than failing the deploy outright.
  let image = prImage;
  try {
    run("sudo", ["docker", "pull", prImage]);
  } catch {
    console.warn(
      `${prImage} not found (seedApp "${seedApp}" unchanged in this PR); falling back to ${latestImage}`,
    );
    run("sudo", ["docker", "pull", latestImage]);
    image = latestImage;
  }

  // App image provides firebase-admin; mount checkout scripts + prod SA dir.
  run("sudo", [
    "docker",
    "run",
    "--rm",
    "-e",
    `NODE_PATH=/repo/packages/${seedApp}/node_modules`,
    "-v",
    "/opt/services/data/app-env:/opt/services/data/app-env:ro",
    "-v",
    `${repoRoot}/scripts:/repo/scripts:ro`,
    "--entrypoint",
    "node",
    image,
    "/repo/scripts/qa/firestore-qa.mjs",
    "seed",
    "--pr",
    String(pr),
    "--app",
    app,
  ]);
}

// Static SPAs get all their content, permissions, form storage and mail from these,
// at their own pr-<n>-<service> hosts (see generate-compose). They have to be
// deployed with the SPA even when this PR didn't change them, or the preview site
// comes up with no CMS content at all.
const SPA_STATIC_SERVICES = ["wl-cms", "wl-auth", "wl-forms", "site-mail"];

/** This PR's image for app if one was built, else the published :latest. */
function imageTagFor(pr, app, owner) {
  const base = `ghcr.io/${String(owner).toLowerCase()}/wl-universe-${app}`;
  try {
    run("sudo", ["docker", "pull", `${base}:pr-${pr}`]);
    return `pr-${pr}`;
  } catch {
    console.warn(`${base}:pr-${pr} not found (${app} unchanged in this PR); using :latest`);
    return "latest";
  }
}

/**
 * New v2 sites (apps.mjs `provision`) share the wladminportal service account of an existing
 * site; copy it to <app>-serviceAccountKey.json if this is the site's first deploy anywhere
 * (the prod deploy does the same in scripts/glados/provision-site.sh). Seeding and the QA
 * wl-cms/wl-auth/wl-forms resolve the site's account by that file name.
 */
function ensureServiceAccount(app) {
  const from = APP_BY_NAME[app]?.provision?.serviceAccountFrom;
  if (!from) return;
  const dir = "/opt/services/data/app-env";
  const dest = path.join(dir, `${app}-serviceAccountKey.json`);
  const src = path.join(dir, `${from}-serviceAccountKey.json`);
  sh(
    `if sudo test -f ${JSON.stringify(dest)}; then echo "service account present: ${app}"; ` +
      `else sudo cp -p ${JSON.stringify(src)} ${JSON.stringify(dest)} && echo "service account copied: ${from} -> ${app}"; fi`,
  );
}

function deployOne({ pr, app, owner, sha }) {
  if (app === "storybook") {
    // The catalog reads live prod CMS content with a read-only key (writes get 403 from wl-cms).
    sh(`sudo bash ${JSON.stringify(path.join(repoRoot, "scripts/glados/provision-cms-read-key.sh"))}`);
  }
  ensureQaEnv(app, pr);
  ensureServiceAccount(app);
  ensureAssets(pr, app);
  const tag = imageTagFor(pr, app, owner);

  const project = qaProjectName(pr, app);
  const composeDir = path.join(QA_COMPOSE_ROOT, `pr-${pr}`, app);
  const composeFile = path.join(composeDir, "compose.yml");
  sh(`sudo mkdir -p ${JSON.stringify(composeDir)}`);

  const yaml = generateCompose({
    pr,
    app,
    owner,
    tag,
  });
  const tmp = path.join("/tmp", `qa-compose-${pr}-${app}.yml`);
  fs.writeFileSync(tmp, yaml);
  sh(`sudo cp ${JSON.stringify(tmp)} ${JSON.stringify(composeFile)}`);
  fs.unlinkSync(tmp);

  // Prefer registry pull; fall back to a local tag (useful for smoke tests).
  try {
    run("sudo", [
      "docker",
      "compose",
      "-p",
      project,
      "-f",
      composeFile,
      "pull",
    ]);
  } catch (err) {
    console.warn(
      `compose pull failed for ${app}:${tag}; trying local image if present`,
    );
    const image = `ghcr.io/${String(owner).toLowerCase()}/wl-universe-${app}:${tag}`;
    try {
      execFileSync("sudo", ["docker", "image", "inspect", image], {
        stdio: "ignore",
      });
    } catch {
      throw err;
    }
  }

  seedFirestore(pr, app, owner);

  run("sudo", [
    "docker",
    "compose",
    "-p",
    project,
    "-f",
    composeFile,
    "up",
    "-d",
    "--remove-orphans",
  ]);
  run("sudo", ["docker", "compose", "-p", project, "-f", composeFile, "ps"]);

  const url = qaUrl(pr, app);
  run("node", [
    path.join(repoRoot, "scripts/qa/update-active-json.mjs"),
    "upsert",
    "--pr",
    String(pr),
    "--app",
    app,
    "--url",
    url,
    "--sha",
    sha || "",
  ]);

  return {
    app,
    project,
    container: qaContainerName(pr, app),
    url,
    liveness: `${url}/liveness`,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  sh(`sudo mkdir -p ${JSON.stringify(QA_ASSETS_ROOT)}`);
  const deployments = [];
  const apps = [...args.apps];
  if (apps.some((app) => APP_BY_NAME[app].kind === "spa-static")) {
    // Services first, so they're up before the sites that call them.
    const services = [...SPA_STATIC_SERVICES];
    // Sites that sell event tickets (apps.mjs `events`) also call wl-events (WL-28).
    if (apps.some((app) => APP_BY_NAME[app].events)) services.push("wl-events");
    const missing = services.filter((svc) => !apps.includes(svc));
    apps.unshift(...missing);
  }
  for (const app of apps) {
    deployments.push(
      deployOne({
        pr: args.pr,
        app,
        owner: args.owner,
        sha: args.sha,
      }),
    );
  }
  const summary = { ok: true, pr: Number(args.pr), deployments };
  console.log(JSON.stringify(summary, null, 2));
  if (args.out) {
    fs.writeFileSync(args.out, `${JSON.stringify(deployments)}\n`);
  }
}

main();
