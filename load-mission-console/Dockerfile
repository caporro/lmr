ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc
FROM ${NODE_IMAGE} AS build
WORKDIR /workspace
COPY load-mission-console/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY src/contract.ts src/bundle.ts ./src/
COPY load-mission-console/src ./load-mission-console/src
COPY load-mission-console/tsconfig.json ./load-mission-console/
RUN ./node_modules/.bin/tsc -p load-mission-console/tsconfig.json && npm prune --omit=dev --offline --no-audit --no-fund

FROM ${NODE_IMAGE} AS console
WORKDIR /console
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4280 DATA_DIR=/data
COPY --from=build /workspace/node_modules ./node_modules
COPY --from=build /workspace/load-mission-console/dist ./dist
COPY load-mission-console/package.json ./
COPY load-mission-console/public ./public
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4280
CMD ["node","dist/load-mission-console/src/main.js"]
