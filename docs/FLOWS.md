# Fluxos — guia

Decisões: [ADR 0011](adr/0011-flow-builder.md). Pagamentos: [PAYMENTS.md](PAYMENTS.md).

## Exemplo: venda de curso

1. **Enviar mensagem** — "Olá {{nome}}! Vou preparar seu pedido."
2. **Perguntar** — "Qual o seu e-mail?" → guarda em `email`
3. **Criar cobrança PIX** — R$ 49,90, produto "Curso", e-mail `{{email}}`
4. **Enviar pagamento** — QR Code + copia e cola
5. **Aguardar pagamento** — 60 minutos
6. **Se o pagamento… Pago**
   - Então: **Liberar conteúdo** (link) → **Pós-venda** ("Obrigado, {{nome}}!")
   - Senão: **Enviar mensagem** ("Não recebi o pagamento…")

Palavras-chave: `quero o curso, informações`. Ative em **Fluxos → (fluxo) → Ativar**.

## Como funciona

- Escrever uma palavra-chave inicia o fluxo (uma execução por conversa). Durante a execução a IA não responde.
- O worker avança as execuções a cada 5 s; pagamento confirmado pela AmploPay retoma o fluxo na hora do próximo ciclo.
- **Fluxos → Execuções recentes** mostra cada execução, variáveis e passos; dá para cancelar.
- O fluxo ativo não aceita edição inválida; para mudar muito, pause, edite e ative de novo (execuções em andamento
  seguem a versão antiga).

## API

`GET|POST /flows` · `GET|PATCH|DELETE /flows/:id` · `POST /flows/:id/status` (`DRAFT|ACTIVE|PAUSED`) ·
`POST /flows/:id/start` (`conversationId`) · `GET /flow-runs` · `GET /flow-runs/:id` · `POST /flow-runs/:id/cancel`.

## Variáveis de ambiente

`PAYMENTS_CUSTOMER_EMAIL` (worker, opcional) — e-mail padrão quando o passo "Criar cobrança" não informa um.

## Testes

`pnpm --filter @multizap/flows test` (13) e `pnpm --filter @multizap/api test -- flows`.
