FROM rclone/rclone:1.76.0 AS rclone

FROM node:22-bookworm-slim AS web-builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --workspaces
COPY web ./web
# The PWA type-checks against the shared pairing helpers of the server and mobile client.
COPY server/src/pairing/route-policy.ts ./server/src/pairing/
COPY mobile/src/pairing/hmac.ts ./mobile/src/pairing/
RUN npm --workspace web run build

FROM rust:1.96-bookworm AS rust-builder
WORKDIR /app/server/rust
COPY server/rust ./
RUN cargo build --locked --release

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl fonts-dejavu-core libheif-examples libimage-exiftool-perl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=rust-builder /app/server/rust/target/release/revela-photos /usr/local/bin/revela-photos
COPY --from=web-builder /app/web/dist /app/web/dist

WORKDIR /app
ENV FOTOTECA_HOST=0.0.0.0
ENV FOTOTECA_PORT=4880
ENV FOTOTECA_DATA_DIR=/data
ENV FOTOTECA_WEB_DIST=/app/web/dist
VOLUME ["/data"]
EXPOSE 4880
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl --fail --silent "http://127.0.0.1:${FOTOTECA_PORT}/healthz" || exit 1
CMD ["revela-photos"]
