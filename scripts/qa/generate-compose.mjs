#!/usr/bin/env node
/**
 * Generate ephemeral QA compose YAML for one app + PR.
 *
 *   node scripts/qa/generate-compose.mjs --pr 42 --app beyond-the-bell --owner r2pen2
 *   node scripts/qa/generate-compose.mjs --pr 42 --app beyond-the-bell --out /tmp/compose.yml
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_BY_NAME,
  cmsCollectionPrefix,
  imageName,
  qaContainerName,
  qaHostname,
  qaRouterName,
} from "./apps.mjs";

function parseArgs(argv) {
  const args = { pr: null, app: null, owner: "r2pen2", out: null, tag: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pr" && argv[i + 1]) args.pr = String(argv[++i]);
    else if (a === "--app" && argv[i + 1]) args.app = argv[++i];
    else if (a === "--owner" && argv[i + 1]) args.owner = argv[++i];
    else if (a === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (a === "--tag" && argv[i + 1]) args.tag = argv[++i];
  }
  if (!args.pr || !args.app) throw new Error("--pr and --app are required");
  if (!APP_BY_NAME[args.app]) throw new Error(`Unknown app: ${args.app}`);
  args.tag = args.tag || `pr-${args.pr}`;
  return args;
}

function yamlQuote(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * `ssoPaths` (e.g. ["/admin"]) go through the joed.dev SSO (sso@file; Lumos decides who gets in), as in
 * the app's prod compose. The public router strips the identity header so nothing else can claim it.
 */
export function ssoLabels(entry, router, host) {
  const paths = entry.ssoPaths || [];
  if (!paths.length) return "";
  const tick = "`";
  const rule = `Host(${tick}${host}${tick}) && (${paths.map((p) => `PathPrefix(${tick}${p}${tick})`).join(" || ")})`;
  return [
    `      traefik.http.routers.${router}.service: ${router}`,
    `      traefik.http.routers.${router}.middlewares: ${router}-no-identity`,
    `      traefik.http.middlewares.${router}-no-identity.headers.customrequestheaders.X-Auth-Request-Email: ""`,
    `      traefik.http.routers.${router}-sso.rule: ${rule}`,
    `      traefik.http.routers.${router}-sso.entrypoints: web`,
    `      traefik.http.routers.${router}-sso.priority: "100"`,
    `      traefik.http.routers.${router}-sso.service: ${router}`,
    `      traefik.http.routers.${router}-sso.middlewares: sso@file`,
    "",
  ].join("\n");
}

export function generateCompose({ pr, app, owner, tag }) {
  const entry = APP_BY_NAME[app];
  const container = qaContainerName(pr, app);
  const router = qaRouterName(pr, app);
  const host = qaHostname(pr, app);
  const image = `${imageName(owner, app)}:${tag}`;
  const envFile = `/opt/services/data/app-env/qa/${app}.env`;
  // Apps with `prEnv` also load the PR's own settings (Stripe test settings for wl-events and
  // site-billing, written by scripts/qa/<app>-qa-env.mjs); later files override earlier ones.
  const envFiles = entry.prEnv ? [envFile, `/opt/services/data/app-env/qa/pr-${pr}/${app}.env`] : [envFile];
  const assetsRoot = `/opt/services/data/app-assets/qa/pr-${pr}/${app}`;
  const prodAssets = `/opt/services/data/app-assets/${app}`;
  const prodSa = `/opt/services/data/app-env/${app}-serviceAccountKey.json`;
  const port = String(entry.port);

  const volumes = [];
  if (entry.kind === "spa") {
    if (entry.cms) {
      // Prod images/static read-only + real Firebase SA; CMS writes go to qa-pr-* collections.
      volumes.push(
        `      - ${prodAssets}/static:/repo/packages/${app}/static:ro`,
        `      - ${prodAssets}/images:/repo/packages/${app}/images:ro`,
        `      - ${prodSa}:/repo/packages/${app}/config/serviceAccountKey.json:ro`,
      );
    } else {
      volumes.push(
        `      - ${assetsRoot}/static:/repo/packages/${app}/static`,
        `      - ${assetsRoot}/images:/repo/packages/${app}/images`,
        `      - ${assetsRoot}/serviceAccountKey.json:/repo/packages/${app}/config/serviceAccountKey.json:ro`,
      );
    }
    if (entry.extraVolumes?.includes("cal")) {
      volumes.push(
        `      - ${assetsRoot}/cal.json:/repo/packages/${app}/config/cal.json:ro`,
      );
    }
  } else if (entry.kind === "spa-static") {
    // Static nginx SPA — no site volumes; APIs are wl-cms / wl-auth / wl-forms / site-mail.
  } else if (entry.kind === "express") {
    volumes.push(
      `      - ${assetsRoot}:/opt/services/data/app-assets/${app}`,
    );
    if (app === "wl-cms" || app === "wl-auth" || app === "wl-forms" || app === "wl-events") {
      // Shared host SA files: <slug>-serviceAccountKey.json
      volumes.push(
        `      - /opt/services/data/app-env:/opt/services/data/app-env:ro`,
      );
    }
  }

  const environment = [
    `      PORT: ${yamlQuote(port)}`,
  ];
  if (entry.kind === "express" && app === "site-mail") {
    environment.push(
      `      SITE_MAIL_LOG_DIR: /opt/services/data/app-assets/site-mail`,
      `      SITE_MAIL_DISABLE_SEND: ${yamlQuote("1")}`,
    );
  }
  if (entry.kind === "express" && app === "site-billing") {
    // Isolate Traefik writes so QA cannot soft-block production hosts.
    environment.push(
      `      SITE_BILLING_STATE_DIR: /opt/services/data/app-assets/site-billing`,
      `      SITE_BILLING_TRAEFIK_DYNAMIC_PATH: /opt/services/data/app-assets/site-billing/billing-blocks.yml`,
      `      SITE_BILLING_TRAEFIK_SERVICE_URL: ${yamlQuote(`http://${container}:${port}`)}`,
      `      SITE_BILLING_ALLOW_DEBUG: ${yamlQuote("true")}`,
    );
  }
  if (entry.kind === "express" && entry.cms !== false && app === "wl-cms") {
    environment.push(
      `      CMS_COLLECTION_PREFIX: ${yamlQuote(cmsCollectionPrefix(pr))}`,
    );
  }
  if (entry.kind === "express" && app === "wl-events") {
    // Same per-PR Firestore copies as the preview's wl-cms (events, registrations, counters), a
    // Stripe test key only, and Connect onboarding pages on the preview's own host.
    environment.push(
      `      CMS_COLLECTION_PREFIX: ${yamlQuote(cmsCollectionPrefix(pr))}`,
      `      WL_EVENTS_REQUIRE_TEST_MODE: ${yamlQuote("true")}`,
      `      WL_EVENTS_PUBLIC_URL: ${yamlQuote(`https://${host}`)}`,
      // The bookings admin routes (WL-39) ask the preview's wl-auth who an admin is.
      `      WL_AUTH_URL: ${yamlQuote(`https://${qaHostname(pr, "wl-auth")}`)}`,
      `      WL_AUTH_API_KEY: ${yamlQuote("qa-not-for-production")}`,
    );
  }
  if (entry.kind === "spa-static") {
    const cmsHost = qaHostname(pr, "wl-cms");
    const authHost = qaHostname(pr, "wl-auth");
    const formsHost = qaHostname(pr, "wl-forms");
    const mailHost = qaHostname(pr, "site-mail");
    environment.push(
      `      WL_CMS_URL: ${yamlQuote(`https://${cmsHost}`)}`,
      `      WL_CMS_API_KEY: ${yamlQuote("qa-not-for-production")}`,
      `      WL_CMS_SITE: ${yamlQuote(app)}`,
      `      WL_AUTH_URL: ${yamlQuote(`https://${authHost}`)}`,
      `      WL_AUTH_API_KEY: ${yamlQuote("qa-not-for-production")}`,
      `      WL_AUTH_SITE: ${yamlQuote(app)}`,
      `      WL_FORMS_URL: ${yamlQuote(`https://${formsHost}`)}`,
      `      WL_FORMS_API_KEY: ${yamlQuote("qa-not-for-production")}`,
      `      WL_FORMS_SITE: ${yamlQuote(app)}`,
      `      SITE_MAIL_URL: ${yamlQuote(`https://${mailHost}`)}`,
      `      SITE_MAIL_API_KEY: ${yamlQuote("qa-not-for-production")}`,
      `      SITE_MAIL_SITE_SLUG: ${yamlQuote(app)}`,
    );
    if (entry.events) {
      environment.push(
        `      WL_EVENTS_URL: ${yamlQuote(`https://${qaHostname(pr, "wl-events")}`)}`,
        `      WL_EVENTS_SITE: ${yamlQuote(app)}`,
      );
    }
  }
  if (entry.cms && entry.kind === "spa") {
    environment.push(
      `      CMS_COLLECTION_PREFIX: ${yamlQuote(cmsCollectionPrefix(pr))}`,
    );
  }

  const volumesBlock =
    volumes.length > 0
      ? `    volumes:\n${volumes.join("\n")}\n`
      : "";

  return `services:
  ${app}:
    image: ${image}
    container_name: ${container}
    restart: "no"
    env_file:
${envFiles.map((f) => `      - ${f}`).join("\n")}
    environment:
${environment.join("\n")}
${volumesBlock}    networks:
      - proxy
    labels:
      com.centurylinklabs.watchtower.enable: "false"
      traefik.enable: "true"
      traefik.http.routers.${router}.rule: Host(\`${host}\`)
      traefik.http.routers.${router}.entrypoints: web
${ssoLabels(entry, router, host)}      traefik.http.services.${router}.loadbalancer.server.port: ${yamlQuote(port)}

networks:
  proxy:
    external: true
`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const yaml = generateCompose(args);
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, yaml);
    console.log(args.out);
  } else {
    process.stdout.write(yaml);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
