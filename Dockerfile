# Read-only public demo for Railway (or any container host). No secrets, no wallet.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=optional || npm install
COPY tsconfig.json ./
COPY config ./config
COPY src ./src
COPY skills ./skills
COPY assets ./assets
COPY data/demo ./data/demo
ENV NODE_ENV=production LIVE_COLLECT=1 DASH_POLL_SECONDS=30
EXPOSE 8787
CMD ["npx", "tsx", "src/dashboard/server.ts"]
