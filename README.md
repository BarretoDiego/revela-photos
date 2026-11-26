# Fototeca

Fototeca é uma biblioteca privada de fotos e vídeos para a Barreto Personal Suite. O servidor no Homelab guarda os originais. A PWA e o app iOS/Android navegam por miniaturas e derivados leves.

## Fototeca em execução

![Galeria Web do Fototeca com fotografias orbitais e um vídeo de teste organizados por mês.](docs/screenshots/web-galeria.png)

*A PWA carrega miniaturas WebP da biblioteca local. Fotografias do acervo NASA Johnson Space Center.*

Veja também as capturas do visualizador, dos álbuns, do compartilhamento, do mapa, da reprodução HLS e da fila em dry-run. [Capturas e reprodução](docs/screenshots/README.md) · [Manifesto para o Portal](docs/screenshots/manifest.json)

## Como funciona

- **Originais e metadados.** Os bytes ficam em `data/library/YYYY/MM/<sha256>_<nome>`, com deduplicação física por SHA-256. O SQLite WAL guarda o catálogo, EXIF, câmera, data, GPS, álbuns e permissões.
- **Streaming.** ThumbHash, miniatura WebP de até 320 px e prévia de até 1600 px. Vídeos recebem pôster, MP4 de reprodução progressiva e HLS adaptativo com duas variantes. O original fica disponível para download explícito.
- **Sync.** O app consulta os hashes em lote, envia os arquivos faltantes em blocos retomáveis e associa os componentes das Live Photos. **Liberar espaço** revê os bytes locais e pede ao Homelab que recalcule os hashes antes da confirmação de exclusão do sistema.
- **Compartilhamento.** Pareamento v2 por QR/link e código de seis dígitos. Tokens são individuais e revogáveis. Contas de amigos acessam bibliotecas e álbuns autorizados. Links compartilhados têm expiração.
- **Demonstração.** Web e mobile incluem uma galeria de amostra acessível na tela inicial. O servidor também pode gerar um acervo local com `FOTOTECA_DEMO_MODE=1` e um diretório de dados de teste.

HEIC usa `heif-convert` quando Sharp não tem o codec. RAW usa a prévia JPEG embutida quando disponível. Formatos sem decodificador compatível continuam disponíveis pelo download do original. O app iOS usa PhotoKit para ler os recursos originais, inclusive a faixa de vídeo de Live Photos e fotos alternativas RAW/JPEG disponibilizadas pelo sistema. A sincronização manual pode solicitar originais do iCloud. Sincronização em segundo plano e exclusão dependem das permissões e da execução concedida pelo sistema operacional.

## Desenvolvimento local

Requer Rust `1.96+` para o servidor, Node `22.13+` com npm para a PWA e os testes de contrato, e FFmpeg para os derivados de vídeo. Instale `heif-enc` e `heif-convert` para executar o teste HEIC e gerar prévias. O servidor usa `exiftool` para extrair prévias RAW quando presentes.

```bash
npm ci
npm --prefix mobile ci

npm run typecheck
npm run build
npm test
npm run lint:hygiene

npm run dev:server
npm run dev:web
```

O servidor Rust escuta em `127.0.0.1:4880`. A compilação de produção gera `server/rust/target/release/revela-photos`, que também é o executável usado pelo serviço systemd. A PWA de desenvolvimento usa a porta `5178`. Para testar o servidor de demonstração, use `FOTOTECA_DEMO_MODE=1 FOTOTECA_DATA_DIR=./data/demo npm run dev:server`. A PWA também aceita `/?demo=1`.

Em `mobile/`, use `npx expo start` para desenvolver e `npx expo export --platform all` para gerar os bundles. O acesso aos recursos originais do iOS e a execução em segundo plano requerem uma build nativa. Em um aparelho pareado, rode **Sincronizar agora** uma vez para conceder acesso à mídia. O resultado de cada ciclo inclui os arquivos que não estavam disponíveis para leitura.

## Armazenamento

Tudo o que a Fototeca guarda fica em `FOTOTECA_DATA_DIR` (`library/` com os originais, `cache/` com miniaturas, prévias e streams, `tmp/uploads/`, `fototeca.sqlite` e `devices.json`). Em disco de dados dedicado, siga a convenção da suite (`docs/storage-layout.md` no workspace): `FOTOTECA_DATA_DIR=<SUITE_DATA_ROOT>/fototeca` na execução nativa/systemd, ou `FOTOTECA_HOST_DATA_DIR=<SUITE_DATA_ROOT>/fototeca` no Docker Compose (vazio mantém o volume nomeado).

## Deploy no Homelab

### Subir o servidor local

Com Docker Compose, copie `.env.example` para `.env`, edite a configuração e execute:

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:4880/healthz
```

Com systemd, instale o repositório em `~/fototeca`, execute `npm ci && npm run build` e instale a unidade de usuário:

```bash
mkdir -p ~/.config/fototeca ~/.config/systemd/user
cp .env.example ~/.config/fototeca/fototeca.env
cp deploy/systemd/fototeca.service ~/.config/systemd/user/fototeca.service
systemctl --user daemon-reload
systemctl --user enable --now fototeca.service
```

Edite o arquivo de ambiente para escolher um volume persistente. O serviço publica a saúde em `/healthz` e o manifesto da suite em `/.well-known/suite-service.json`.

### Modo Easy (Tailscale)

Habilite MagicDNS e HTTPS na tailnet. Com `tailscale` e `jq` no Homelab, use `./deploy/tailscale-serve.sh --print-url` para descobrir o endereço HTTPS do nó e configurar `FOTOTECA_PUBLIC_URLS`. Suba o servidor local e execute `./deploy/tailscale-serve.sh`. O Serve publica a porta `8480` na tailnet e encaminha para `127.0.0.1:4880`. Para amigos, use Tailscale Sharing e Grants limitadas à porta do aplicativo.

### Modo Full Self-Hosted (Headscale + Caddy)

Conecte o Homelab e os clientes ao Headscale usando o cliente Tailscale e o endereço de coordenação do seu servidor. Use o nome descoberto com `--print-url` se o sufixo MagicDNS estiver sob um domínio seu, ou configure um hostname próprio no DNS da rede. Copie [o Caddyfile de exemplo](deploy/Caddyfile.headscale.example) e configure `FOTOTECA_DNS_NAME` e `FOTOTECA_MESH_IP` no ambiente do Caddy. O exemplo usa um build do Caddy com `caddy-dns/cloudflare` e um token DNS em `CF_API_TOKEN`. Adapte o provedor à sua zona.

Valide o Caddyfile antes de recarregar o proxy. O exemplo escuta só no IP da malha na porta `8480` e solicita certificados Let's Encrypt via DNS-01. Configure `FOTOTECA_PUBLIC_URLS=https://<seu-hostname>:8480` no servidor e permita a porta nas ACLs ou Grants do Headscale. Documentação do [Caddy para HTTPS automático](https://caddyserver.com/docs/automatic-https).

### Primeiro pareamento

Abra a PWA pelo loopback do Homelab. Se estiver em outra máquina, use um túnel SSH local para a porta `4880`. Em Docker, gere o primeiro token no terminal do próprio Homelab:

```bash
docker compose exec -T fototeca revela-photos owner-token
```

Cole o token em **Avançado** na PWA e guarde-o como uma credencial. O comando mostra o token uma vez e salva somente o SHA-256 no servidor. Na tela **Pareamento**, gere o QR. No celular, escaneie o QR. No navegador remoto, cole o convite exibido com o QR. Compare o código de seis dígitos antes de aprovar o perfil Dono ou Amigo.

Qualquer hostname HTTPS com cadeia e nome válidos para o sistema funciona nos modos Easy e Full Self-Hosted. Rotas LAN, mDNS e IPs privados ou CGNAT sem DNS exigem `fp` no convite. A PWA e o transporte Expo atuais bloqueiam essas rotas até haver suporte à pinagem do certificado folha. Use o hostname HTTPS do proxy nos dois clientes.

### Redundância opcional no Google Photos

Configure pelo painel **Redundância**, depois execute uma simulação. Ela registra quais arquivos seriam enviados e mantém esses itens na fila real.

- **OAuth:** habilite a Photos Library API e obtenha o refresh token com o escopo `photoslibrary.appendonly`. Configure `FOTOTECA_GPHOTOS_OAUTH_CLIENT_ID`, `FOTOTECA_GPHOTOS_OAUTH_CLIENT_SECRET` e `FOTOTECA_GPHOTOS_OAUTH_REFRESH_TOKEN` no servidor. [Google Photos Library API](https://developers.google.com/photos/library/guides/upload-media).
- **rclone:** configure um remote Google Photos com cliente OAuth próprio e caminho gravável sob `album`. A configuração padrão usa `gphotos:album/Fototeca`, com diretórios por ano e mês. Se usar Docker, disponibilize a configuração do rclone ao contêiner para permitir a renovação do token. [Backend Google Photos do rclone](https://rclone.org/googlephotos/).

Depois de verificar um envio real, confira o item na conta Google e o estado no Fototeca. O Homelab é a fonte dos originais e da verificação SHA-256. A recuperação via Google Photos depende dos formatos, limites e capacidades de download da API.

## Licença e privacidade

[GNU AGPL-3.0-or-later](LICENSE) · [Política de privacidade](PRIVACY_POLICY.md) · [Avisos de terceiros](THIRD-PARTY-NOTICES.md) · [Contribuição](CONTRIBUTING.md)
