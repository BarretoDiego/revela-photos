# Política de Privacidade — Fototeca

**Última atualização:** 2026-11-24

O **Fototeca** é um aplicativo gratuito e de código aberto (GNU AGPL-3.0-or-later) projetado para conectar seus dispositivos diretamente ao servidor privado escolhido por você (como seu computador pessoal ou homelab na sua rede Tailscale ou Headscale).

## Dados Coletados

- **Nenhum dado pessoal é enviado aos desenvolvedores.** O aplicativo não possui telemetria, rastreadores, anúncios nem servidores centrais operados pelo autor.
- **Armazenamento local:** tokens de dispositivo e preferências de sincronização ficam no Keychain do iOS ou armazenamento protegido pelo Android Keystore via `expo-secure-store`. A PWA guarda seu token no armazenamento local da origem. O app mantém miniaturas em cache local.
- **Tráfego de rede:** toda comunicação ocorre diretamente entre o aplicativo e o endereço HTTPS do servidor configurado por você.
- **Redundância opcional para o Google Photos:** quando configurada explicitamente no servidor do homelab pelo usuário, a sincronização secundária ocorre diretamente entre o seu servidor e a sua conta Google, usando credenciais armazenadas apenas no seu próprio servidor.

## Permissões do Dispositivo

- **Câmera:** usada exclusivamente para ler o QR Code do Pareamento v2 com o seu servidor.
- **Fotos e Mídia:** usada para realizar backup automático da sua galeria para o seu homelab e, mediante confirmação explícita no recurso *"Liberar espaço no aparelho"*, remover da fototeca do sistema os itens cujo SHA-256 foi confirmado no servidor. O sistema pode propagar a exclusão para os outros aparelhos ligados à mesma fototeca compartilhada.
- **Execução em segundo plano e Rede local:** usada para manter o backup automático de fotos e vídeos conforme as políticas configuradas (ex.: apenas Wi-Fi, rota mesh preferida ou carregando).

## Modo Demonstração

Para fins de avaliação e revisão em lojas de aplicativos, o Fototeca inclui um **Modo Demonstração** offline com imagens de amostra geradas localmente, sem necessidade de configurar um servidor ou conceder acesso à sua galeria pessoal.

## Contato e Código-Fonte

Código-fonte completo, auditoria e suporte: <https://github.com/BarretoDiego/fototeca>
