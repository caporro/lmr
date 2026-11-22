# syntax=docker/dockerfile:1
FROM node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS base
WORKDIR /app
FROM base AS build
COPY package*.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM base AS agy-install
ARG TARGETARCH
COPY docker/antigravity-releases.json docker/install-antigravity.mjs /tmp/lrp-install/
RUN node /tmp/lrp-install/install-antigravity.mjs "$TARGETARCH"

FROM base AS runtime
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data
USER node
EXPOSE 4100
CMD ["node", "dist/main.js"]

FROM runtime AS codex
USER root
ARG CODEX_VERSION=0.171.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 git \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund "@openai/codex@${CODEX_VERSION}" \
 && codex --version
COPY --chmod=0755 docker/start-codex.sh /usr/local/bin/start-codex
COPY docker/healthcheck-codex.mjs /app/healthcheck-codex.mjs
ENV HOME=/data/codex CODEX_HOME=/data/codex CODEX_VERSION=${CODEX_VERSION} CODEX_SANDBOX_MODE=container
USER node
ENTRYPOINT ["start-codex"]
CMD ["node", "dist/main-codex.js"]
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["node", "/app/healthcheck-codex.mjs"]

FROM runtime AS claude-code
USER root
ARG CLAUDE_VERSION=2.1.312
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 git \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
 && claude --version
COPY --chmod=0755 docker/start-claude.sh /usr/local/bin/start-claude
COPY docker/healthcheck-claude.mjs /app/healthcheck-claude.mjs
ENV HOME=/data/claude-home CLAUDE_CONFIG_DIR=/data/claude CLAUDE_VERSION=${CLAUDE_VERSION} CLAUDE_SANDBOX_MODE=container DISABLE_AUTOUPDATER=1
USER node
ENTRYPOINT ["start-claude"]
CMD ["node", "dist/main-claude.js"]
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["node", "/app/healthcheck-claude.mjs"]

FROM runtime AS mcp-gateway
ENV PORT=4500
CMD ["node", "dist/main-gateway.js"]
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 CMD ["node", "--input-type=module", "-e", "const r=await fetch('http://127.0.0.1:'+process.env.PORT+'/health');if(!r.ok)process.exit(1)"]

FROM runtime AS antigravity
USER root
RUN usermod -d /data/antigravity node
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates dbus-daemon gnome-keyring libsecret-tools python3 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=agy-install /usr/local/bin/agy /usr/local/bin/agy
COPY --chmod=0755 docker/start-antigravity.sh /usr/local/bin/start-antigravity
COPY --chmod=0755 docker/import-antigravity-home.sh /usr/local/bin/import-antigravity-home
ENV HOME=/data/antigravity AGY_VERSION=1.5.14 XDG_RUNTIME_DIR=/tmp/lrp-session DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/lrp-session/bus
ENV AGY_SANDBOX_MODE=container
USER node
ENTRYPOINT ["start-antigravity"]
CMD ["node", "dist/main.js"]
