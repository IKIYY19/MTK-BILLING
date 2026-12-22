# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim

ARG VITE_API_URL=/api
ARG VITE_GOOGLE_CLIENT_ID

ENV VITE_API_URL=${VITE_API_URL}
ENV VITE_GOOGLE_CLIENT_ID=${VITE_GOOGLE_CLIENT_ID}

RUN apt-get update && apt-get install -y --no-install-recommends wireguard-tools iproute2 iptables bash openssh-client sshpass postgresql-client && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.26.1 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY artifacts/api-server/package.json artifacts/api-server/package.json
COPY artifacts/mikrotik-billing/package.json artifacts/mikrotik-billing/package.json
COPY artifacts/mockup-sandbox/package.json artifacts/mockup-sandbox/package.json
COPY lib/api-client-react/package.json lib/api-client-react/package.json
COPY lib/api-spec/package.json lib/api-spec/package.json
COPY lib/api-zod/package.json lib/api-zod/package.json
COPY lib/db/package.json lib/db/package.json
COPY scripts/package.json scripts/package.json

RUN --mount=type=cache,id=mtk-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline

COPY . .

# cache-bust: force frontend rebuild when source changes (2026-12-15 firmware UI)
ARG FRONTEND_BUILD_REV=2

RUN --mount=type=cache,id=mtk-vite-cache,target=/app/artifacts/mikrotik-billing/node_modules/.vite \
    PORT=4173 BASE_PATH=/ NODE_OPTIONS=--max-old-space-size=1024 \
    pnpm --filter @workspace/mikrotik-billing run build
RUN mkdir -p public && cp -R artifacts/mikrotik-billing/dist/public/. public/

ENV NODE_ENV=production
ENV PORT=5000

EXPOSE 5000
EXPOSE 51820/udp

CMD ["node", "artifacts/api-server/src/index.js"]
