FROM debian:bookworm-slim

WORKDIR /pb

# ca-certificates diperlukan supaya PocketBase bisa panggil API eksternal (mis. webhook) via HTTPS
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget \
    && rm -rf /var/lib/apt/lists/*

COPY pocketbase ./pocketbase
COPY pb_migrations ./pb_migrations
COPY pb_hooks ./pb_hooks
COPY pb_data ./pb_data

RUN chmod +x ./pocketbase

EXPOSE 8090

HEALTHCHECK --interval=10s --timeout=5s --retries=5 \
    CMD wget -q --spider http://127.0.0.1:8090/api/health || exit 1

CMD ["./pocketbase", "serve", "--http=0.0.0.0:8090", "--dir=/pb/pb_data", "--migrationsDir=/pb/pb_migrations", "--hooksDir=/pb/pb_hooks", "--hooksWatch=false"]
