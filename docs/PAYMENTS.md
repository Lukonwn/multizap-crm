# Pagamentos — guia técnico

Decisões e limitações: [ADR 0010](adr/0010-pagamentos-multi-gateway.md).

## Arquitetura

```
Painel (Pagamentos)      Agentes IA / Fluxos
        │                        │
   API /payments/*        blocks.ts (6 blocos)
        └──────────┬─────────────┘
             PaymentEngine ── GatewayManager (contas, chaves cifradas)
                   │
            PaymentAdapter (AmploPay, …)  ←  registry.ts
                   ▲
   POST /webhooks/payments/:accountId → Webhook Center (token → evento → conferência → status)
```

Tabelas: `payment_gateways`, `payment_gateway_accounts`, `payment_gateway_capabilities`, `payment_transactions`,
`payment_transaction_events`, `payment_webhook_events`, `payment_refunds`, `payment_flow_settings`, `payment_waits`,
`payment_releases`.

## Configurar a AmploPay

1. **Pagamentos → Gateways → AmploPay → Adicionar conta**: nome, chave pública (`x-public-key`) e secreta
   (`x-secret-key`). Marque como padrão para a escolha automática. Use **Testar conexão**.
2. O endereço de webhook de cada conta aparece no cartão (`<WEB_ORIGIN>/api/webhooks/payments/<id-da-conta>`). Cada
   cobrança já vai com `callbackUrl` e token exclusivo; se quiser, cadastre o mesmo endereço no painel da AmploPay e,
   se usar token geral, informe-o no campo opcional da conta.
3. Para cobrar pela IA: em **MultiZap AI → Entregáveis**, marque _Item pago_ + _Cobrar por PIX automaticamente_ e
   defina `PAYMENTS_CUSTOMER_EMAIL` no **worker** (e-mail exigido pela AmploPay).

## Variáveis de ambiente

| Variável                  | Onde        | Para quê                                                                 |
| ------------------------- | ----------- | ------------------------------------------------------------------------ |
| `CREDENTIALS_MASTER_KEY`  | api, worker | Cifra das chaves. Sem ela o módulo responde 503.                         |
| `WEB_ORIGIN`              | api, worker | Monta o endereço público do webhook (`callbackUrl`).                     |
| `PAYMENTS_CUSTOMER_EMAIL` | worker      | E-mail enviado à AmploPay nas cobranças da IA (contatos não têm e-mail). |

## Escolha manual × automática

`PaymentFlowSetting(scopeType, scopeId)`: por agente (`agent`/id) em **Gateways → Conta de pagamento por agente**. Sem
configuração = automática (conta padrão). Manual com a conta desativada → a cobrança falha e o administrador é avisado.

## Blocos (contrato)

| Bloco            | Função                   | Entrada → saída                                                                                |
| ---------------- | ------------------------ | ---------------------------------------------------------------------------------------------- |
| Criar cobrança   | `runCreateChargeBlock`   | valor, cliente, produto, seleção → `transactionId`, `status`, `pixCode`, `expiresAt`, `amount` |
| Enviar pagamento | `runSendPaymentBlock`    | `transactionId`, conversa, opções (QR, código, valor, instruções) via `PaymentSender`          |
| Aguardar         | `runWaitForPaymentBlock` | `resumeKey` único + prazo → retoma por evento (`onWaitResumed`) ou expira (`expireWaits`)      |
| Condição         | `paymentConditionBlock`  | status atual × status esperados → verdadeiro/falso                                             |
| Liberar conteúdo | `runReleaseContentBlock` | só com `COMPLETED`; `contentKey` garante uma única liberação                                   |
| Pós-venda        | `runPostSaleBlock`       | disparado após a liberação                                                                     |

Eventos: `onStatusChange` (mudança de status) e `onWaitResumed` (retomada de espera).

## Adicionar outro gateway

1. Crie `packages/payments/src/<provedor>/adapter.ts` implementando `PaymentAdapter` (veja o exemplo fictício no teste
   `novo provedor sem mexer no motor` em `test/engine.test.ts`).
2. Registre com `registerAdapter(new MeuAdapter())` em `apps/api/src/app.ts` e `apps/worker/src/main.ts`.
3. Pronto: aparece em **Gateways**, aceita várias contas, entra na escolha manual/automática e nas transações.

## API

`GET /payments/gateways` · `POST /payments/accounts` · `PATCH|DELETE /payments/accounts/:id` ·
`POST /payments/accounts/:id/{test,default}` · `GET|PUT /payments/settings/:scopeType/:scopeId` ·
`GET /payments/transactions` (filtros: `status`, `gatewayId`, `accountId`, `method`, `q`, `from`, `to`, `cursor`) ·
`GET /payments/summary` · `GET /payments/transactions/:id` · `POST /payments/transactions/:id/{reconcile,refund}` ·
`POST /webhooks/payments/:accountId` (público, autenticado pelo token). Códigos de erro: `PAYMENT_*`.

## Testes

`pnpm --filter @multizap/payments test` (45: adaptador, motor, webhooks, reembolso, blocos, seleção) e
`pnpm --filter @multizap/api test -- payments` (API + integração com entregáveis). Nenhum teste faz cobrança real.
