# Cloudflare Containers run linux/amd64.
# Debian trixie (glibc) matches Cloudflare's own managed image base, and Node 26 is current.
FROM --platform=linux/amd64 node:26-trixie-slim

WORKDIR /app
COPY server.js .

EXPOSE 8080
CMD ["node", "server.js"]
