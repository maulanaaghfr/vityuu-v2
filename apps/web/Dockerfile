# PENTING: image ini di-build dengan context ROOT monorepo (lihat docker-compose.yml),
# bukan context ./apps/web, karena project ini pakai npm workspaces dengan satu
# package-lock.json di root. Kalau context-nya cuma folder ini, `npm ci` akan gagal.

# ---- Stage 1: build ----
FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/pocketbase/package.json apps/pocketbase/package.json
RUN npm ci

COPY apps/web apps/web

WORKDIR /app/apps/web

# Env ini di-inject saat BUILD (Vite membakar nilainya ke bundle JS), bukan saat container jalan
ARG VITE_API_URL
ARG VITE_POCKETBASE_URL
ARG VITE_MIDTRANS_CLIENT_KEY
ARG VITE_MIDTRANS_IS_PRODUCTION
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_POCKETBASE_URL=$VITE_POCKETBASE_URL
ENV VITE_MIDTRANS_CLIENT_KEY=$VITE_MIDTRANS_CLIENT_KEY
ENV VITE_MIDTRANS_IS_PRODUCTION=$VITE_MIDTRANS_IS_PRODUCTION
ENV NODE_ENV=production

# outDir di package.json relatif ("../../dist/apps/web"), hasil build jatuh di /app/dist/apps/web
RUN npm run build

# ---- Stage 2: serve ----
FROM nginx:1.27-alpine

COPY --from=build /app/dist/apps/web /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
