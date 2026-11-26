# Avisos de Software de Terceiros — Fototeca

O **Fototeca** é licenciado sob **GNU AGPL-3.0-or-later** (Copyright © 2026 Diego Barreto, <https://github.com/BarretoDiego>).

Este projeto utiliza bibliotecas e ferramentas de código aberto cujas licenças são preservadas abaixo:

## Servidor (`server/`)

| Pacote / Ferramenta | Licença | Uso |
|---|---|---|
| Axum, Tokio e Tower HTTP | MIT | Servidor HTTP assíncrono, arquivos estáticos e CORS |
| rusqlite / SQLite | MIT / domínio público | Banco local e persistência em modo WAL |
| image, webp / libwebp | MIT OR Apache-2.0 / BSD-3-Clause | Miniaturas e prévias rasterizadas em WebP |
| resvg | Apache-2.0 OR MIT | Rasterização local de SVG para derivados em WebP |
| kamadak-exif | BSD-2-Clause | Extração de metadados EXIF |
| qrcode (Rust) | MIT OR Apache-2.0 | QR Code SVG e PNG de pareamento |
| sha2, hmac e getrandom | MIT OR Apache-2.0 | Hashes de integridade, códigos de verificação e tokens individuais |
| reqwest / rustls | MIT OR Apache-2.0 / Apache-2.0 OR ISC OR MIT | Cliente HTTPS do backup via Google Photos |
| Node.js (`node:sqlite`, `node:crypto`, `node:http`) | MIT | Servidor de referência usado em testes de compatibilidade |
| Fastify (`fastify`, `@fastify/cors`, `@fastify/static`) | MIT | Servidor HTTP de referência para testes de compatibilidade |
| Sharp (`sharp`, libvips) | Apache-2.0 / LGPL-3.0 | Geração de thumbnails WebP (`320px`), previews HD (`1600px`) e leitura de dimensões |
| exifr (`exifr`) | MIT | Extração de metadados EXIF, câmera, data e GPS (JPEG/HEIC/TIFF/RAW/PNG) |
| thumbhash (`thumbhash`) | MIT | Geração de micro-placeholders compactos para carregamento instantâneo |
| qrcode (`qrcode`) | MIT | Geração de QR Codes para o Pareamento v2 |
| FFmpeg *(opcional no sistema)* | LGPL-2.1+ / GPL-2.0+ | Extração de frames de vídeo e transcodificação leve MP4/HLS |
| libheif | LGPL-3.0 | Conversão local de HEIC para gerar derivados |
| ExifTool | Artistic-1.0-Perl OR GPL-1.0-or-later | Extração de JPEG embutido em RAW |
| rclone *(opcional no sistema)* | MIT | Adaptador opcional de redundância para Google Photos |

## Web PWA (`web/`)

| Pacote | Licença | Uso |
|---|---|---|
| React & React DOM | MIT | Interface editorial responsiva |
| Vite | MIT | Bundler e servidor de desenvolvimento |
| Lucide React | ISC | Ícones vetoriais |
| thumbhash | MIT | Decodificação instantânea de placeholders no cliente |

## Mobile (`mobile/`)

| Pacote | Licença | Uso |
|---|---|---|
| Expo SDK & React Native | MIT | Aplicativo multiplataforma Android e iOS (`dev.barreto.fototeca`) |
| expo-secure-store | MIT | Armazenamento seguro de tokens no Keychain / Android Keystore |
| expo-camera | MIT | Leitura do QR Code do Pareamento v2 |
| expo-media-library | MIT | Acesso controlado à galeria local para sync e liberação segura de espaço |
| expo-crypto & @noble/hashes | MIT | Hash SHA-256 e HMAC-SHA256 local do Pareamento v2 |
| expo-image | MIT | Carregamento e cache de miniaturas WebP |
| expo-video | MIT | Reprodução MP4 e HLS |
| react-native-url-polyfill | MIT | Interpretação WHATWG de URLs para a política de rotas |
