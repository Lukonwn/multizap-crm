# ADR 0012 — Radar de Ofertas

## Contexto

Módulo para encontrar ofertas, validá-las, preparar a mensagem e publicar nos grupos e canais de WhatsApp do próprio usuário, com limites configuráveis, fila persistente e histórico.

## Decisões

- **Pacote `@multizap/radar`** com motores independentes: Discovery (fontes), Affiliate (links), DealIntelligence (validação/desconto), Creative (mensagem), Publishing (fila e limites), Analytics.
- **Dados reais apenas.** Desconto = (anterior − atual) / anterior × 100, só com preço anterior confiável. Sem dados suficientes a oferta fica BLOQUEADA ou aguardando; nada é inventado.
- **Links de afiliado** são sempre informados pelo usuário (gerados no programa oficial). Link comum nunca é publicado no lugar do de afiliado; sem link a oferta fica em NEEDS_LINK.
- **Fila no Postgres** (`RadarPost`, único por oferta+destino). O worker (tick de 15 s) reserva posts dentro de uma transação com `pg_advisory_xact_lock`, aplicando intervalo, limite por hora e por dia em três escopos (global, nicho, destino). Um post em SENDING conta para os limites; SENDING travado >10 min vira FAILED ("resultado incerto") e nunca é reenviado sozinho.
- **Gateway** executa `send-radar-post`, revalidando tudo no envio e só marcando SENT depois do id devolvido pelo WhatsApp. Imagem baixada com proteção SSRF (https, tipos e tamanho limitados, IP privado bloqueado).
- **Reuso das instâncias existentes**; grupos listados por leitura da própria instância; canais por convite.
- **Publicação em canal não verificada**: suportada pela biblioteca, mas sem teste real. O destino só é "verificado" após a primeira publicação confirmada. Se algo não for possível, o post pode ser preparado e publicado manualmente; só vira SENT quando o usuário confirma.
- **Mercado Livre**: fonte registrada como "não pronta". O conector depende de documentação oficial e credenciais; até lá, produtos entram manualmente ou por importação.
- **Resultados** (cliques, vendas, comissões): indisponíveis sem fonte oficial; o painel diz isso, sem simular.

## Consequências

Migração aditiva `20261208120000_radar` (rollback em `docs/migrations`). Nenhum segredo no front-end.
