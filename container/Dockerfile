# Cloudflare Containers run linux/amd64.
# Debian trixie (glibc) matches Cloudflare's own managed image base, and Node 26 is current.
FROM --platform=linux/amd64 node:26-trixie-slim

# CA certificates: required by Modal's in-container agent (TLS to its control
# plane). Harmless on Cloudflare; node bundles its own store.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server.js .

EXPOSE 8080
CMD ["node", "server.js"]
