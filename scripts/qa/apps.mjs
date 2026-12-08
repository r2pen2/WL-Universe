/**
 * Canonical QA / publish app catalog.
 * app-slug === compose / matrix name (e.g. beyond-the-bell).
 */

/** Legacy docs label; hosts themselves live under QA_HOST_DOMAIN for Universal SSL. */
export const QA_DOMAIN = "qa.joed.dev";

/** First-level joed.dev label so Cloudflare Universal SSL (*.joed.dev) covers QA hosts. */
export const QA_HOST_DOMAIN = "joed.dev";

const SPA_STATIC_DOCKERFILE = "deploy/docker/spa-static.Dockerfile";
const SPA_NODE_DOCKERFILE = "deploy/docker/node-react-express.Dockerfile";

/** SPA apps that sync web-legos into the image. */
export const SPA_APPS = [
  {
    app: "nicole-levin",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
    siteKey: "NL",
  },
  {
    app: "a-new-day-coaching",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
    siteKey: "ANDC",
  },
  {
    app: "a-new-day-coaching-crm",
    port: 3008,
    kind: "spa",
    dockerfile: SPA_NODE_DOCKERFILE,
    extraVolumes: ["cal"],
  },
  {
    app: "beyond-the-bell",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
  },
  {
    app: "wl-admin-portal",
    port: 25565,
    kind: "spa",
    dockerfile: SPA_NODE_DOCKERFILE,
    extraVolumes: [],
  },
  {
    app: "you-can-do-it-gardening",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
  },
  {
    app: "joe-dobbelaar",
    port: 3002,
    kind: "spa",
    dockerfile: SPA_NODE_DOCKERFILE,
    extraVolumes: [],
  },
  {
    app: "talk-about-dreams",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
    siteKey: "TAG",
  },
  {
    app: "boston-mixtape",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
    siteKey: "BBM",
  },
  {
    app: "room01890",
    port: 8080,
    kind: "spa-static",
    dockerfile: SPA_STATIC_DOCKERFILE,
    extraVolumes: [],
    cms: true,
    siteKey: "R01",
    // Sells event tickets through wl-events (WL-28): QA previews deploy a wl-events next to it.
    events: true,
    // First prod deploy creates its env file, service account (shared wladminportal project) and
    // auth/forms keys on glados: scripts/glados/provision-site.sh.
    provision: { serviceAccountFrom: "boston-mixtape", mailProfileFrom: "TALK_ABOUT_DREAMS" },
  },
];

/** Apps that seed/cleanup prefixed Firestore CMS collections for QA. */
export function cmsQaApps() {
  return new Set(SPA_APPS.filter((a) => a.cms).map((a) => a.app));
}

export function cmsCollectionPrefix(pr) {
  return `qa-pr-${pr}-`;
}

export const EXPRESS_APPS = [
  {
    app: "site-mail",
    port: 3020,
    kind: "express",
    dockerfile: "deploy/docker/node-express.Dockerfile",
  },
  {
    app: "wl-cms",
    port: 3021,
    kind: "express",
    dockerfile: "deploy/docker/node-express.Dockerfile",
  },
  {
    app: "wl-auth",
    port: 3022,
    kind: "express",
    dockerfile: "deploy/docker/node-express.Dockerfile",
  },
  {
    app: "wl-forms",
    port: 3023,
    kind: "express",
    dockerfile: "deploy/docker/node-express.Dockerfile",
  },
  {
    app: "site-billing",
    port: 3024,
    kind: "express",
    dockerfile: "deploy/docker/node-express.Dockerfile",
    // /admin is behind the joed.dev SSO, as in prod. The PR's env file holds Stripe test settings
    // (scripts/qa/site-billing-qa-env.mjs).
    ssoPaths: ["/admin"],
    prEnv: true,
  },
  {
    // Event tickets (WL-28). Its own Dockerfile keeps the repo layout so it can load server-legos
    // cmsCollections/siteHealth and web-legos api/events.js + api/storefront.js + api/booking.js; `watch` rebuilds it when those change.
    app: "wl-events",
    port: 3025,
    kind: "express",
    dockerfile: "deploy/docker/wl-events.Dockerfile",
    prEnv: true,
    watch: ["packages/server-legos/cmsCollections.js", "packages/server-legos/siteHealth.js", "packages/web-legos/api/events.js", "packages/web-legos/api/storefront.js", "packages/web-legos/api/booking.js"],
  },
];

export const DOCS_APPS = [
  {
    app: "docs",
    port: 8080,
    kind: "docs",
    dockerfile: "deploy/docker/docs-static.Dockerfile",
  },
];

/**
 * Static sites with no WL services: the component catalog (tools/storybook, WL-7). It renders
 * web-legos and every site's client source, so detect-changed-apps rebuilds it when any of those change.
 */
export const STATIC_APPS = [
  {
    app: "storybook",
    port: 8080,
    kind: "static",
    dockerfile: "deploy/docker/storybook.Dockerfile",
  },
];

/** QA preview apps (no docs host). */
export const ALL_APPS = [...SPA_APPS, ...EXPRESS_APPS, ...STATIC_APPS];

/** Prod publish / deploy matrix. */
export const PUBLISH_APPS = [...SPA_APPS, ...EXPRESS_APPS, ...DOCS_APPS, ...STATIC_APPS];

export const APP_BY_NAME = Object.fromEntries(
  PUBLISH_APPS.map((a) => [a.app, a]),
);

export function qaHostname(pr, app) {
  return `pr-${pr}-${app}.${QA_HOST_DOMAIN}`;
}

export function qaUrl(pr, app) {
  return `https://${qaHostname(pr, app)}`;
}

export function qaProjectName(pr, app) {
  return `qa-pr-${pr}-${app}`;
}

export function qaContainerName(pr, app) {
  return `qa-pr-${pr}-${app}`;
}

export function qaRouterName(pr, app) {
  return `qa-pr-${pr}-${app}`;
}

export function imageName(owner, app) {
  return `ghcr.io/${owner.toLowerCase()}/wl-universe-${app}`;
}

export function dockerfileFor(appEntry) {
  return appEntry.dockerfile || "deploy/docker/node-react-express.Dockerfile";
}
