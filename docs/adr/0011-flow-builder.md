# ADR 0011 — Flow Builder (fluxos de conversa com pagamento)

> **Atualização (canvas):** a definição passou de árvore de passos para **grafo** (`nodes` + `edges` com posição na tela),
> editado com `@xyflow/react`. Blocos: início, texto, imagem, vídeo, áudio, arquivo, digitando, input, atraso,
> randomizer, go to, pagamento (saídas `paid`/`unpaid`), entrega, nota. Cada bloco vira uma instrução com mapa
> `saída → índice`; a execução guarda só o índice. A regra "entrega só após pago" é validada por percurso do grafo
> (nenhum caminho alcança uma Entrega sem passar pela saída `paid`) e a execução continua exigindo `COMPLETED`.
> Fluxos e execuções do formato antigo não são convertidos: execuções antigas em andamento terminam com erro claro.
> Enviar mídia usa a Biblioteca de Arquivos (mensagem `pending:` + `send-reply`); "digitando" usa `send-presence`.
> O texto abaixo descreve o v1 (lista de passos) e vale no que não foi substituído.

## Contexto

O módulo de pagamentos ([ADR 0010](0010-pagamentos-multi-gateway.md)) entregou os 6 blocos como serviços, sem tela para
montá-los. O MultiZap precisava de fluxos próprios (sem depender de n8n ou outra ferramenta externa).

## Decisão

- **Modelo**: `flows` (definição em árvore de passos, versão), `flow_runs` (uma execução por conversa; guarda o
  programa compilado, o índice da próxima instrução e as variáveis) e `flow_run_steps` (histórico). Editar o fluxo não
  altera execuções em andamento (o programa é copiado na partida).
- **Passos**: enviar mensagem, perguntar e guardar a resposta, esperar um tempo, criar cobrança PIX, enviar pagamento
  (QR + copia e cola), aguardar pagamento, **se o pagamento…** (então/senão), liberar conteúdo, pós-venda, encerrar.
  Variáveis `{{nome}}`, `{{valor}}`, `{{produto}}`, `{{codigo_pix}}` e as criadas pelas perguntas.
- **Compilação**: a árvore vira uma lista de instruções com saltos; a execução só guarda o índice, então sobrevive a
  reinício. Esperas por resposta, prazo e pagamento retomam por evento ou por um `tick` a cada 5 s no worker.
- **Validação ao ativar**: enviar pagamento exige cobrança antes; aguardar exige cobrança; condição, liberar e pós-venda
  exigem "aguardar pagamento" antes; ids únicos; limites de passos e de aninhamento. Ativo não aceita edição inválida.
- **Gatilho**: palavra-chave (por palavra inteira, sem acento nem maiúscula), por instância ou todas. Um contato só tem
  **uma execução ativa**; enquanto ela existe, as mensagens do contato são absorvidas pelo fluxo e a **IA não responde**
  (o gateway passou a enfileirar a mensagem também quando há fluxo ativo, sem agente de IA).
- **Segurança do pagamento**: o fluxo usa os mesmos blocos do módulo de pagamentos. "Liberar conteúdo" lê o status do
  banco e só libera com `COMPLETED`, uma única vez por (venda, conteúdo). Criar cobrança nunca libera nada.
- **Concorrência**: reserva curta por execução (`locked_until`) e trava da conversa na criação; mensagens e cobranças não
  duplicam com avanços simultâneos (testado).

## Limitações

- Blocos sem execução real (Vídeo Nota, Botões, Localização, Smart Delay, Order Bump, Upsell, Downsell, Grupo
  Temporário) aparecem desativados. Áudio de fluxo vai como arquivo de áudio comum, não como mensagem de voz.
- Início **manual** existe na API (`POST /flows/:id/start`), mas a tela só configura o gatilho por palavra-chave.
- Resposta a "perguntar" é texto livre (sem validação de e-mail). Sem resposta no prazo o fluxo termina sem inventar valor.
- Mensagem do contato durante a espera de pagamento é absorvida (sem resposta automática); o administrador vê em Fluxos.
- A AmploPay exige e-mail: pergunte antes (`{{email}}`) ou defina `PAYMENTS_CUSTOMER_EMAIL`.
- Editor visual verificado só com API simulada no navegador; arrastar/ligar blocos não tem teste automatizado.
- Não testado com WhatsApp nem AmploPay reais (provedor e envio simulados nos testes).

## Migração

`20261206120000_flows` é aditiva, com rollback testado em `docs/migrations/20261206120000_flows.down.sql`.
