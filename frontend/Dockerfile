# Console image — built from the monorepo root context, like the backend image. The
# compose `frontend` service builds this file.
FROM node:24-alpine AS build
WORKDIR /app

# The registry `npm ci` downloads from (compose passes NPM_CONFIG_REGISTRY through, for a site
# behind a mirror). npm reads it from the environment; the lockfile's registry.npmjs.org URLs are
# rewritten to it.
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org/

# Every workspace manifest, not just this one: `npm ci` validates the lockfile
# against the complete workspace set and rejects it as out of sync if one is
# missing.
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN --mount=type=cache,target=/root/.npm \
  npm ci --ignore-scripts \
    --fetch-retries=5 \
    --fetch-retry-factor=2 \
    --fetch-retry-mintimeout=1000 \
    --fetch-retry-maxtimeout=60000 \
    --fetch-timeout=120000

# Map configuration affects the frontend build, not workspace installation. Keep it below
# the dependency layer so changing it preserves the shared backend/frontend install cache.
ARG VITE_AMAP_KEY=
ARG VITE_AMAP_SECURITY_JS_CODE=
ENV VITE_AMAP_KEY=$VITE_AMAP_KEY
ENV VITE_AMAP_SECURITY_JS_CODE=$VITE_AMAP_SECURITY_JS_CODE

COPY packages/shared ./packages/shared
COPY frontend ./frontend
RUN npm run build -w navfleet-frontend

FROM nginxinc/nginx-unprivileged:1.31-alpine
# Web-history routing means unknown paths must fall back to index.html. See frontend/nginx.conf.
COPY --from=build /app/frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/frontend/dist /usr/share/nginx/html
