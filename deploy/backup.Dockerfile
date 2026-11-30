FROM postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
RUN apk add --no-cache nodejs npm bash age util-linux
WORKDIR /app
COPY package*.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --workspace @cibo/api --no-audit --no-fund
COPY scripts/recovery/oci/package*.json scripts/recovery/oci/
RUN npm ci --prefix scripts/recovery/oci --omit=dev --no-audit --no-fund
COPY scripts/recovery scripts/recovery/
ENTRYPOINT ["flock", "-n", "/archives/.worker", "node", "scripts/recovery/server-worker.mjs"]
