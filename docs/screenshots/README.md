# Fototeca em execução

Capturas da PWA Web v0.1.0 no commit `1be60126c1246f1a4748ba78a306158d3d1fd226`. O build de produção foi aberto no preview T3 em perfil anônimo e servido por uma instância com SQLite e biblioteca temporários. O manifesto contém os nomes, textos alternativos e legendas em formato legível pelo Portal. A partir da raiz da Suite, use `apps/fototeca/docs/screenshots/manifest.json`. Os arquivos do manifesto ficam no mesmo diretório. [Manifesto das capturas](manifest.json)

## Galeria e detalhe

![Galeria com fotografias orbitais e um clipe de teste organizados por mês.](web-galeria.png)

*A timeline carrega miniaturas WebP do servidor local e organiza o acervo por mês.*

![Foto orbital das Bahamas no visualizador com botão Original e painel de informações e SHA-256.](web-detalhe-foto.png)

*O visualizador mostra a prévia WebP. O botão Original solicita o arquivo armazenado no servidor.*

## Álbuns e compartilhamento

![Três álbuns com capas, número de itens e ações Abrir e Link 7d.](web-albuns.png)

*Álbuns do acervo de demonstração, com capas e criação de links temporários.*

![Página do álbum Terra vista do espaço com seis fotografias e data de expiração.](web-album-compartilhado.png)

*Página do visitante aberta por um link de sete dias. Após a captura, o link foi revogado e o endpoint retornou HTTP 404.*

## Mapa e lugares

![Mapa do Fototeca com marcadores nas Bahamas e no Himalaia e cartões de locais abaixo.](web-mapa-lugares.png)

*O mapa agrupa fotos por coordenadas de demonstração. Na projeção global, os rótulos dos locais próximos nas Bahamas se sobrepõem.*

## Reprodução HLS

![Clipe sintético colorido aberto no player, com tempo de reprodução e opção para baixar o original.](web-reproducao-hls.png)

*O navegador abriu a playlist `index.m3u8` e avançou no clipe sintético servido localmente.*

## Redundância

![Painel de redundância com sete originais confirmados, zero envios e registros dry_run_ok.](web-redundancia-dry-run.png)

*Captura local de um ciclo real em dry-run. O worker verificou sete originais e mostrou zero envios ao Google Photos.*

## Como reproduzir

Na raiz do repositório Fototeca, com Node 22.13+ e FFmpeg disponíveis:

```bash
npm ci
npm run build
node scripts/preview-screenshots.mjs
```

O script baixa seis fotografias públicas, normaliza a orientação dos JPEGs, gera o clipe de teste e importa as mídias. Datas e coordenadas são metadados de demonstração. Abra o endereço de loopback impresso pelo script em uma aba isolada. Use 1280 × 800 px para as telas principais e 1280 × 1050 px para a redundância.

1. Abra **Fotos**. Selecione **Bahamas.jpg** para mostrar a prévia e o painel de integridade. Em **Cartela de movimento.mp4**, inicie a reprodução e pause após o primeiro segundo.
2. Em **Álbuns**, gere **Link 7d** para **Terra vista do espaço**. Abra o link local, capture apenas a área do app e revogue o link em **Compartilhados**.
3. Em **Mapa & Lugares**, selecione **Bahamas**.
4. Em **Redundância GPhotos**, mantenha o adaptador **Dry-run** e clique em **Executar ciclo agora**. Confira os registros e o contador de envios.
5. Feche a aba que abriu e interrompa o script com Ctrl+C para remover a biblioteca temporária.

## Origem das mídias

Image courtesy of the Earth Science and Remote Sensing Unit, NASA Johnson Space Center. As imagens mostram a Terra vista do espaço e foram usadas para documentar a interface. A cartela em vídeo foi gerada localmente com o filtro de teste do FFmpeg. [Diretrizes de uso da NASA](https://eol.jsc.nasa.gov/faq/)

- [Bahamas](https://images.nasa.gov/details/iss071e449837)
- [Aurora orbital](https://images.nasa.gov/details/iss058e005282)
- [Ilha de Eleuthera](https://images.nasa.gov/details/sts066-88-056)
- [Himalaia, Scott Kelly](https://images.nasa.gov/details/iss044e044204)
- [Aurora boreal, Samantha Cristoforetti](https://images.nasa.gov/details/iss043e059141)
- [Bancos das Bahamas](https://images.nasa.gov/details/sts054-152-102)

## Capturas pendentes

- **Android e iOS** — galeria e detalhe nativos, pareamento por câmera, sync em segundo plano e **Liberar espaço no aparelho** dependem de uma sessão isolada em dispositivo ou simulador de QA.
- **Pareamento Web** — geração do convite e aprovação de um aparelho exigem uma captura que não mostre QR, segredo ou código ativo.
- **Importação pela interface, Configurações e Modo Demonstração embutido** — esta sessão usou importação pelo servidor de teste e capturou o fluxo Web no tema claro.
- **Envio real ao Google Photos** — o painel mostra apenas o dry-run local. A captura de um envio confirmado depende de uma conta de QA autorizada.
