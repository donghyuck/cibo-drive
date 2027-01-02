# Staged Linux binary and backup scripts only. The default target has no Node.
FROM postgres:17-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 AS base
RUN apt-get update && apt-get install -y --no-install-recommends age bash ca-certificates tar gzip findutils && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --chmod=755 cibo-rust-api /usr/local/bin/cibo-rust-api
COPY run-scheduled-backup.sh scripts/recovery/
ENTRYPOINT ["/usr/local/bin/cibo-rust-api","--backup-worker"]

FROM node:24-trixie-slim AS oci-deps
WORKDIR /oci
COPY oci/package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY oci/offsite.mjs ./

FROM base AS remote
COPY state.mjs scripts/recovery/
COPY --from=oci-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=oci-deps /oci scripts/recovery/oci/
RUN node --version

FROM base AS local
