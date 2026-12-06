# Fluxos — guia

Decisões: [ADR 0011](adr/0011-flow-builder.md). Pagamentos: [PAYMENTS.md](PAYMENTS.md).

## Editor visual

**Fluxos → (fluxo)** abre o editor em tela cheia: lista **Blocos Disponíveis** à esquerda (clique ou arraste para o
canvas), canvas com minimapa e zoom, painel de **Detalhes** à direita (configura o bloco selecionado) e barra superior
com nome, desfazer/refazer (Ctrl+Z / Ctrl+Shift+Z), **Editar / Desempenho**, configurações (palavras-chave, instância),
Ativar/Pausar e Salvar. Ligue as saídas (bolinhas à direita) à entrada de outro bloco; cada saída leva a um só bloco.

| Categoria   | Bloco                            | O que faz                                                                                                   |
| ----------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Comunicação | Texto                            | Mensagem com `{{variáveis}}`                                                                                |
|             | Imagem / Vídeo / Áudio / Arquivo | Envia arquivo da **Biblioteca de Arquivos** (legenda opcional)                                              |
|             | Digitando...                     | Mostra "digitando…" por N segundos e segue                                                                  |
|             | Input do Usuário                 | Pergunta, guarda a resposta em `{{variável}}`; saída "Sem resposta" após o prazo                            |
| Lógica      | Atraso                           | Espera um tempo                                                                                             |
|             | Randomizer                       | Sorteia entre 2 e 5 caminhos (chance igual)                                                                 |
|             | Go To                            | Pula para outro bloco                                                                                       |
| Pagamento   | Gerar pagamento                  | Cria a cobrança PIX, envia QR Code + copia e cola, espera; saídas **Pago** / **Não pago**                   |
| Entrega     | Entrega                          | Libera o conteúdo — **só aceita ligação vinda de "Pago"** (validado ao salvar/ativar e de novo na execução) |
| Outros      | Nota/Comentário                  | Anotação sua, não executa                                                                                   |

Aparecem desativados ("Em breve"): Vídeo Nota, Botões, Localização, Smart Delay, Gatilho (use as palavras-chave nas
configurações), Order Bump, Upsell, Downsell, Grupo Temporário. Não têm execução real hoje.

## Exemplo: venda de curso

`Início → Texto → Input do Usuário (email) → Gerar pagamento (R$ 49,90, e-mail {{email}})` e então
`Pago → Entrega (link) → Texto "Obrigado"`; `Não pago → Texto "Não recebi o pagamento…"`.

## Como funciona

- **Gatilho**: em Configurações do fluxo, escolha _Qualquer mensagem recebida_ (começa com qualquer mensagem, inclusive áudio/imagem, de quem não está em um fluxo; o mesmo contato só reinicia após 24 h) ou _Só com palavra-chave_ (palavra-chave vence quando as duas existem). Uma execução por conversa.
- Escrever uma palavra-chave inicia o fluxo. Durante a execução a IA não responde.
- O worker avança as execuções a cada 5 s; pagamento confirmado retoma o fluxo no próximo ciclo.
- **Desempenho** mostra, por bloco, quantas execuções passaram, quantas aguardam e quantos erros. **Fluxos →
  Execuções recentes** mostra cada execução com variáveis e passos; dá para cancelar.
- O fluxo ativo não aceita edição inválida; execuções em andamento seguem a versão em que começaram.
- Fluxos criados no editor antigo (lista de passos) não são convertidos: abrem vazios com aviso e precisam ser refeitos.

## API

`GET|POST /flows` · `GET|PATCH|DELETE /flows/:id` · `GET /flows/:id/stats` · `POST /flows/:id/status`
(`DRAFT|ACTIVE|PAUSED`) · `POST /flows/:id/start` (`conversationId`) · `GET /flow-runs` · `GET /flow-runs/:id` ·
`POST /flow-runs/:id/cancel`. Definição: `{ nodes: [{id,type,position,data}], edges: [{id,source,sourceHandle,target}] }`.

## Variáveis de ambiente

`PAYMENTS_CUSTOMER_EMAIL` (worker, opcional) — e-mail padrão quando o bloco de pagamento não informa um.

## Testes

`pnpm --filter @multizap/flows test` (15) e `pnpm --filter @multizap/api test -- flows`.
