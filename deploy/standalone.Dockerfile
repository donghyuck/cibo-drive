# Build context is the Cargo release directory. No Node.js or application sources.
FROM debian:trixie-slim
COPY --chmod=755 cibo-rust-api /usr/local/bin/cibo-rust-api
USER 1000:1000
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["cibo-rust-api","--healthcheck"]
ENTRYPOINT ["cibo-rust-api"]
CMD ["--serve"]
