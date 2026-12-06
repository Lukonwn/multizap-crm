# Radar de Ofertas

Menu **Radar de Ofertas** (`/radar`): Painel, Ofertas, Nichos, Destinos, Limites, Histórico.

## Fluxo

1. Crie um **nicho** (nome, cor, palavras-chave, desconto mínimo, modelo de mensagem opcional).
2. Cadastre **destinos** (grupo ou canal de uma instância já conectada). Grupos: use "atualizar lista" para ler os grupos da instância.
3. Cadastre **produtos** (manual) com preço atual e anterior reais e o **seu link de afiliado**.
4. Aprove a oferta e escolha os destinos (um, outro ou ambos); publique agora ou agende. O worker publica respeitando os limites.

## Limites (Limites)

Intervalo mínimo (padrão 10 min), máximo por hora (2), por dia (30, teto), horário permitido e fuso. Nichos e destinos podem ter limites próprios. Pausar tudo / nicho / destino mantém a fila.

## Garantias

- Idempotência: uma oferta só é enfileirada uma vez por destino; mesma oferta/preço não repete dentro de N dias.
- Fila persistente; após reinício, posts presos em SENDING viram FAILED (resultado incerto) e ficam para decisão humana.
- Dados desatualizados ou preço alterado cancelam o post antes do envio.

## Não implementado / não verificado

- Busca automática no Mercado Livre (aguarda documentação oficial e credenciais).
- Envio para canais e listagem de grupos não foram testados em WhatsApp real.
- Cliques, vendas e comissões: indisponíveis.

## Importação, programação e banco (atualização)

- **Importar em lote:** uma oferta por linha; links (afiliado/anúncio/imagem), valores e nome são reconhecidos pelo conteúdo. Sem foto a oferta fica bloqueada.
- **Programar tudo:** mostra a previsão e, ao confirmar, distribui as ofertas aprovadas na fila respeitando intervalo, limites por hora/dia e horário permitido. Ofertas cujo horário passaria da idade máxima do preço ficam de fora, com aviso (aumente o prazo em Limites).
- **Banco:** todo produto cadastrado fica guardado com histórico de publicações. Republicar exige reconfirmar o preço (marca "Preço conferido hoje"); o mesmo produto/preço só volta depois do prazo anti-repetição, como nova rodada da oferta, sem alterar o histórico anterior.
- Links de afiliado não são tratados como expirados: a janela de 24 h do programa é de atribuição por clique, não validade do link.
