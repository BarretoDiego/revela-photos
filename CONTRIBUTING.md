# Contribuindo com o Fototeca

Obrigado pelo interesse em contribuir com o **Fototeca**! Este projeto faz parte da **Barreto Personal Suite** e é licenciado sob **GNU AGPL-3.0-or-later**.

## Princípios do Projeto

1. **Privacidade e Homelab-first:** nenhuma telemetria, nenhum serviço proprietário obrigatório, zero hardcoding de endereços pessoais, tokens ou domínios de tailnet.
2. **Pareamento v2 da Suite:** toda alteração em autenticação/pareamento deve manter compatibilidade total com o protocolo da suite e passar no vetor de teste oficial (`00112233445566778899aabbccddeeff` + `0123456789abcdef` → `625877`).
3. **UX simples + Avançado recolhido:** mantenha os fluxos principais diretos para qualquer pessoa, escondendo ajustes técnicos em seções expansíveis **Avançado**.
4. **Licença e Atribuição:** preserve o arquivo `LICENSE` e os avisos de atribuição a Diego Barreto.

## Desenvolvimento Local

```bash
npm install
npm run typecheck
npm test
npm run lint:hygiene
```

- Servidor (porta local `127.0.0.1:4880`): `npm run dev:server`
- Web PWA (Vite com proxy para `:4880`): `npm run dev:web`
- App Mobile (Expo): `cd mobile && npm install && npm start`

## Pull Requests

- Escreva testes automatizados para novas rotas, pipelines de mídia ou adaptadores de redundância.
- Garanta que `npm run typecheck`, `npm test`, `npm run build` e `npm run lint:hygiene` passem antes de abrir o PR.
- Ao enviar contribuições, você concorda que seu código será distribuído sob a licença **GNU AGPL-3.0-or-later**.
