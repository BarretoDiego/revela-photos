FROM rclone/rclone:1.76.0 AS rclone

FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --workspaces

COPY server ./server
COPY web ./web
RUN npm run build

FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates libheif-examples libimage-exiftool-perl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone

WORKDIR /app
ENV NODE_ENV=production
ENV FOTOTECA_HOST=0.0.0.0
ENV FOTOTECA_PORT=4880
ENV FOTOTECA_DATA_DIR=/data
ENV FOTOTECA_WEB_DIST=/app/web/dist

COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --workspace server --omit=dev

COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

VOLUME ["/data"]
EXPOSE 4880

CMD ["node", "server/dist/index.js"]
