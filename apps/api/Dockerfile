# PENTING: image ini di-build dengan context ROOT monorepo (lihat docker-compose.yml),
# karena project ini pakai npm workspaces dengan satu package-lock.json di root.

FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/pocketbase/package.json apps/pocketbase/package.json
RUN npm ci --omit=dev --workspace=apps/api --include-workspace-root

COPY apps/api apps/api

WORKDIR /app/apps/api

EXPOSE 3001

CMD ["node", "src/main.js"]
