# Standalone immutable image for the Nomad-managed API vertical slice.
# `apps/api-gateway` has compile-time references into sibling apps (provider
# tokens, module wiring for health reporting), so the full `apps` tree is
# required at build time even though only the API entrypoint runs here; the
# runtime image itself carries no other app's server code invoked at startup.
# Offline, digest-pinned verifier; the final runtime does not contain Python.
FROM python:3.13-slim@sha256:ae14d4ce8771606477a81446e7ef429edd6762305fc50c84507c1041fa8285d1 AS security-vendor-verification
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor ./vendor
COPY scripts/rebuild-security-vendors.py ./scripts/rebuild-security-vendors.py
RUN --network=none python3 scripts/rebuild-security-vendors.py && touch /security-vendor-verified

FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS app

WORKDIR /app

USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/*

COPY --chmod=0644 package.json package-lock.json ./
COPY vendor ./vendor
COPY --from=security-vendor-verification /security-vendor-verified /security-vendor-verified
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY scripts/check-feed-promotion-index-recovery.ts ./scripts/
# npm run build invokes this post-emit alias rewriter inside the image.
COPY scripts/rewrite-build-aliases.mjs ./scripts/
COPY apps ./apps
COPY libs ./libs
COPY ops/nomad/api-env-entrypoint.mjs ./ops/nomad/api-env-entrypoint.mjs

ARG PRISMA_GENERATE_DATABASE_URL=postgresql://social_monitor:social_monitor_local_password@localhost:5432/social_monitor
RUN DATABASE_URL="${PRISMA_GENERATE_DATABASE_URL}" npm run prisma:generate && npm run build

# Host checkouts may use umask 077. Keep public image assets root-owned and
# readable by node, preserving executable tools and directory traversal.
RUN chmod -R u=rwX,go=rX \
  apps libs prisma scripts vendor dist ops \
  tsconfig.json tsconfig.build.json prisma.config.ts

ARG SOCIAL_MONITOR_RELEASE_SHA
LABEL org.opencontainers.image.revision="${SOCIAL_MONITOR_RELEASE_SHA}"
LABEL org.opencontainers.image.title="social-monitor-api"
LABEL org.opencontainers.image.source="https://github.com/777genius/social-monitor"

EXPOSE 3000
ENV NODE_ENV=production
ENV SERVICE=api
ENV PATH="/app/node_modules/.bin:${PATH}"
ENV SOCIAL_MONITOR_API_ENV_FILE=/run/social-monitor/api.env
USER node

# The entrypoint reads SOCIAL_MONITOR_API_ENV_FILE (a read-only named host
# volume mount, plan section 6) without eval/shell sourcing, then execs the
# real API process. See ops/nomad/api-env-entrypoint.mjs.
ENTRYPOINT ["node", "ops/nomad/api-env-entrypoint.mjs"]
CMD ["node", "dist/apps/api-gateway/src/main.js"]
