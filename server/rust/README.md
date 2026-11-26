# Servidor Rust do Revela Photos

Este recorte lista a biblioteca e lê metadados, originais, thumbs, previews, vídeo e playlists
HLS a partir do SQLite e dos arquivos já criados pelo Hub Node. Ele
preserva Range, tokens emitidos por dispositivo e a visibilidade de
álbuns compartilhados.

Para executar localmente, use uma cópia consistente do diretório do Hub e
uma porta dedicada.

```sh
cd server/rust
FOTOTECA_DATA_DIR=/caminho/para/copia FOTOTECA_PORT=14880 cargo run --locked --release
cargo test --locked
```

O servidor padrão ainda é o Node. Ingestão, edição, pareamento
e backup precisam de paridade antes da troca.
