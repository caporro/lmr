# syntax=docker/dockerfile:1
FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS base
WORKDIR /app
FROM base AS build
COPY package*.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build

FROM build AS runner-deps
RUN npm prune --omit=dev --omit=optional --no-audit --no-fund

FROM build AS copilot-deps
RUN npm prune --omit=dev --no-audit --no-fund

FROM base AS agy-install
ARG TARGETARCH
COPY docker/antigravity-releases.json docker/install-antigravity.mjs /tmp/lrp-install/
RUN node /tmp/lrp-install/install-antigravity.mjs "$TARGETARCH"

FROM base AS runtime-base
COPY package.json ./
COPY LICENSE /usr/share/doc/lm-runner/LICENSE
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data
USER node
EXPOSE 4100
CMD ["node", "dist/main.js"]

FROM runtime-base AS runtime
COPY --from=runner-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

FROM runtime AS pi
USER root
ENV LRP_PI_VERSION=1.6.0
COPY docker/licenses/pi/${LRP_PI_VERSION}/ /usr/share/doc/lm-runner/pi/
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund "@earendil-works/pi-coding-agent@${LRP_PI_VERSION}" \
 && npm cache clean --force
USER node
CMD ["node", "dist/main-pi.js"]

FROM runtime AS codex
USER root
ARG CODEX_VERSION=0.171.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 git \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force \
 && codex --version
COPY docker/licenses/codex/${CODEX_VERSION}/ /usr/share/doc/lm-runner/codex/
COPY --chmod=0755 docker/start-codex.sh /usr/local/bin/start-codex
COPY docker/healthcheck-codex.mjs /app/healthcheck-codex.mjs
ENV HOME=/data/codex CODEX_HOME=/data/codex CODEX_VERSION=${CODEX_VERSION} CODEX_SANDBOX_MODE=container
USER node
ENTRYPOINT ["start-codex"]
CMD ["node", "dist/main-codex.js"]
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["node", "/app/healthcheck-codex.mjs"]

FROM runtime-base AS keyring-runtime
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates dbus-daemon gnome-keyring libsecret-tools python3 \
 && rm -rf /var/lib/apt/lists/*
ENV XDG_RUNTIME_DIR=/tmp/lrp-session DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/lrp-session/bus

FROM keyring-runtime AS copilot
ENV COPILOT_VERSION=1.0.114
COPY docker/licenses/copilot/${COPILOT_VERSION}/ /usr/share/doc/lm-runner/copilot/
RUN usermod -d /data/copilot node \
 && npm install --global --no-audit --no-fund "@github/copilot@${COPILOT_VERSION}" \
 && npm cache clean --force
ENV HOME=/data/copilot COPILOT_HOME=/data/copilot/.copilot COPILOT_AUTO_UPDATE=false
COPY --from=copilot-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --chmod=0755 docker/start-keyring.sh /usr/local/bin/start-copilot
USER node
ENTRYPOINT ["start-copilot"]
CMD ["node", "dist/main-copilot.js"]

FROM keyring-runtime AS antigravity
RUN usermod -d /data/antigravity node
COPY --from=runner-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=agy-install /usr/local/bin/agy /usr/local/bin/agy
COPY --chmod=0755 docker/start-keyring.sh /usr/local/bin/start-antigravity
COPY --chmod=0755 docker/import-antigravity-home.sh /usr/local/bin/import-antigravity-home
ENV HOME=/data/antigravity AGY_VERSION=1.5.14 AGY_SANDBOX_MODE=container
USER node
ENTRYPOINT ["start-antigravity"]
CMD ["node", "dist/main.js"]
