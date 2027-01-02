ARG BASE
FROM $BASE
COPY --chmod=755 cibo-rust-api /app/cibo-rust-api
ENV CIBO_NATIVE_READS=on
