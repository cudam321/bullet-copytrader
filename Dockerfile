# ── build ────────────────────────────────────────────────────────────────────
FROM node:24-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── runtime ──────────────────────────────────────────────────────────────────
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# Persisted across restarts when a Railway volume is mounted at /data. Without
# one the bot still runs, but the drawdown high-water mark resets on redeploy,
# which also clears any halt the kill switch recorded.
ENV STATE_FILE=/data/copytrader-state.json
RUN mkdir -p /data

CMD ["node", "dist/index.js"]
