# syntax=docker/dockerfile:1
# wl-events (WL-28). Like node-express.Dockerfile, but keeps the repo layout so the service can load
# the shared files it needs: server-legos cmsCollections.js / siteHealth.js and web-legos
# api/events.js, api/storefront.js and api/booking.js (the on-sale, storefront and booking rules the site uses too). Node 24 loads that ES module with require().
# Build context: monorepo root.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /repo/packages/wl-events
COPY packages/wl-events/package*.json ./
RUN npm install --omit=dev --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
ARG PORT=3025

ENV NODE_ENV=production
ENV PORT=${PORT}
# server-legos/siteHealth.js requires express; resolve it from wl-events' own node_modules.
ENV NODE_PATH=/repo/packages/wl-events/node_modules

WORKDIR /repo
COPY packages/server-legos/cmsCollections.js packages/server-legos/siteHealth.js ./packages/server-legos/
COPY packages/web-legos/api/events.js packages/web-legos/api/storefront.js packages/web-legos/api/booking.js ./packages/web-legos/api/
COPY packages/wl-events ./packages/wl-events
COPY --from=deps /repo/packages/wl-events/node_modules ./packages/wl-events/node_modules

WORKDIR /repo/packages/wl-events
EXPOSE ${PORT}

CMD ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "server.js"]
