# syntax=docker/dockerfile:1
FROM node:24.22.1-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts

COPY src ./src
COPY scripts/clean.mjs scripts/build-vector-kernel.mjs ./scripts/
RUN npm run build && npm prune --omit=dev

FROM node:24.22.1-slim

WORKDIR /app
ENV NODE_ENV=production
ENV KB_CACHE_PATH=/data/knowledge.sqlite

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8787
ENTRYPOINT ["node", "dist/index.js"]
