# syntax=docker/dockerfile:1
# Montral probe: runs one check on request, from wherever this container runs. Build from the repository root:
#   docker build -f apps/probe/Dockerfile -t montral-probe .
#   docker run -d -p 8787:8787 -e PROBE_SECRET=… montral-probe

FROM node:22.23.4-alpine AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @montral/probe...
RUN pnpm --filter @montral/probe build:node

FROM node:22.23.4-alpine
RUN apk upgrade --no-cache
ENV NODE_ENV=production PORT=8787
WORKDIR /app
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22
COPY --from=build /src/apps/probe/dist/server.mjs ./server.mjs
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/" >/dev/null || exit 1
CMD ["node", "server.mjs"]
