# syntax=docker/dockerfile:1
# One shared builder compiles every core binary; each service passes
# --build-arg BIN=ams-ws|ams-media|ams-push|ams-mls to pick its runtime binary.
FROM rust:1.100.1-bookworm AS builder
WORKDIR /src
RUN apt-get update \
    && apt-get install -y --no-install-recommends pkg-config libwebp-dev \
    && rm -rf /var/lib/apt/lists/*
COPY . .
# rust-toolchain.toml pins the compiler. Build every binary once so the
# dependency graph is cached across all four service images.
RUN cargo build --release --locked --workspace

FROM debian:bookworm-slim
ARG BIN
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libwebp7 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 1000 --no-create-home aurora
COPY --from=builder "/src/target/release/${BIN}" /usr/local/bin/app
ENV RUST_LOG=info
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/app"]
