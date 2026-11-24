# Fototeca — Google Photos Privado da Suite

Alternativa privada, gratuita e open source (GNU AGPL-3.0-or-later) ao Google Photos, integrada à **Tailscale** e ao **Homelab**.

- **Central no Homelab**: armazena e organiza 100% dos originais (HEIC, RAW, JPEG, MP4, MOV, Live Photos) com deduplicação SHA-256 e metadados EXIF/GPS.
- **Devices leves**: backup automático em segundo plano para o homelab + streaming em qualidade adaptativa (thumbnails micro/grid, preview HD, HLS para vídeos) e modo "Liberar espaço no aparelho".
- **Redundância para o Google Photos**: worker no homelab sincroniza automaticamente a biblioteca consolidada para o Google Photos como backup secundário.
- **Pareamento v2 & Compartilhamento**: pareamento por QR + código de 6 dígitos (padrão Dita), modo Avançado recolhido e compartilhamento de álbuns com amigos pela Tailscale.

> Regras compartilhadas da suite: [../../AGENTS.md](../../AGENTS.md) · Portas Tailnet: `8480–8482`.
