FROM rclone/rclone:1.76.0 AS rclone

FROM node:22-bookworm-slim AS web-builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --workspaces
COPY web ./web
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
CMD ["revela-photos"]
