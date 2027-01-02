# A staged directory with only the release executable and pinned format codecs.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates subversion python3 python3-venv && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt /opt/codec/
RUN python3 -m venv /opt/codec && /opt/codec/bin/pip install --only-binary=:all: --no-cache-dir -r /opt/codec/requirements.txt
COPY extract.py ebook.py thumbnail.py /opt/codec/
COPY --chmod=755 cibo-rust-api /usr/local/bin/cibo-rust-api
USER 1000:1000
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["cibo-rust-api","--healthcheck"]
ENTRYPOINT ["cibo-rust-api"]
CMD ["--serve"]
