# ADR 0010 — Módulo de pagamentos multi-gateway (AmploPay primeiro)

## Contexto

O MultiZap precisa cobrar por PIX e só liberar conteúdo depois de confirmação real. O projeto **não tem Flow Builder**
(os "fluxos" são os agentes do MultiZap AI) e é de **um único administrador** (sem organizações). A documentação da
AmploPay foi fornecida pelo usuário; o que ela não define foi tratado como lacuna (abaixo), nunca inventado.

## Decisão

Pacote `@multizap/payments`, independente de provedor:

- **Adaptador** (`PaymentAdapter`): `createCharge`, `getTransaction`, `refundTransaction`, `validateCredentials`,
  `getCapabilities`, `parseWebhook`. Provedor novo = um adaptador + `registerAdapter` (nada muda no motor, nas telas ou nas
  tabelas). Mercado Pago, Stripe e PagBank aparecem só como "Em breve".
- **Gateway Manager**: provedores e **várias contas por provedor**; chaves cifradas (AES-256-GCM, AAD por conta); só os
  4 últimos caracteres voltam à API; conta padrão única; excluir conta com histórico apenas a desativa.
- **Payment Engine**: grava a transação (`CREATING`) **antes** de chamar o provedor, chave de idempotência única,
  atualização de status por compare-and-set e proteção de transições (`REFUNDED`/`CHARGED_BACK` nunca voltam; criar nunca
  é pagar). Esperas duráveis (`PaymentWait`), recuperação por consulta (`reconcile`) e um único reembolso por transação.
- **Escolha de conta**: _manual_ usa exatamente a conta escolhida; _automática_ usa só a conta padrão. Conta
  desativada/inválida/sem o método → **erro**, nunca outra conta em silêncio.
- **Webhook Center** (`POST /webhooks/payments/:accountId`, público): valida o token **antes de qualquer efeito**
  (token exclusivo do pedido — `isStrictWebhookToken` — ou o da conta, comparação em tempo constante), grava o evento
  (chave única = idempotência), confere o pagamento na API do provedor e só então muda o status. O corpo guardado é
  redigido (sem token, dados do cliente, endereço).
- **Blocos de fluxo** (`blocks.ts`): Criar cobrança, Enviar pagamento, Aguardar pagamento, Condição de pagamento,
  Liberar conteúdo (idempotente, só com `COMPLETED` lido do banco) e Pós-venda — entregues como serviços com contrato e
  eventos, para plugar num futuro Flow Builder.
- **Integração com o MultiZap AI**: entregável com "Cobrar por PIX automaticamente" cria a cobrança, envia QR Code +
  copia e cola, e só chama `confirmPayment` quando a transação fica `COMPLETED` (`settleAiPayment`, no api e no worker,
  mais uma varredura de segurança). Expirada/cancelada cancela o pedido.

## Lacunas da documentação / limitações

- **Teste de credenciais**: não há endpoint documentado; usamos `GET /producer/credentials` (caminho **inferido**) e só
  olhamos o código HTTP. Confirmar com chaves reais; se o caminho for outro, só `validateCredentials` muda.
- **Webhook sem HMAC nem id de evento**: a defesa é o token por pedido + conferência na API + idempotência por
  `EVENTO:transacao`. Se a API de consulta estiver fora, vale o aviso autenticado.
- **E-mail do cliente**: a AmploPay exige; contatos do WhatsApp não têm. Para cobranças da IA, defina
  `PAYMENTS_CUSTOMER_EMAIL` (valor escolhido pelo administrador). Sem ele a cobrança é bloqueada com aviso.
- Só **PIX** (cartão, boleto, assinatura e transferência da AmploPay ficam de fora). `pix.base64` está obsoleto: o QR é
  gerado de `pix.code`.
- **Sem multi-organização**: o isolamento é por conta de pagamento (um aviso de uma conta nunca altera transação de
  outra — testado), não por organização.
- **Sem Flow Builder**: os blocos são serviços; falta a tela de montar fluxos.
- Nunca testado com cobrança real (regra do projeto): os testes usam um provedor simulado.

## Migração

`20261205120000_payments` é aditiva (tabelas novas + 2 colunas com padrão) e tem rollback testado em
`docs/migrations/20261205120000_payments.down.sql`.
