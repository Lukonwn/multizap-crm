# ADR 0009 — Laboratório de Vozes

Status: aceito

## Contexto

O MultiZap AI só respondia em texto. Era preciso cadastrar vozes autorizadas, gerar áudio a partir de texto
(com voz pronta ou clonada por referência), usar esses áudios na Central, nas campanhas e nos agentes, e mostrar
"gravando áudio" ao contato. O pedido assumia que o `google/gemini-3.8-flash-tts` clona voz e que a OpenRouter
converte voz para voz. As duas suposições foram **verificadas no catálogo oficial** (`GET /api/v1/audio/speech/models`)
e a segunda não se confirmou.

## Fatos verificados (catálogo e documentação da OpenRouter)

- `google/gemini-3.8-flash-tts` existe, mas só gera fala com **30 vozes prontas** e aceita `instructions` (estilo).
  Não aceita `input_references`: **não clona**. Saída: PCM ou WAV (24 kHz mono), sem MP3. Lê o texto literalmente,
  então marcações como `[pausa]` seriam faladas.
- Aceitam clonagem por referência (`input_references`, base64): `fish-audio/s2.1-pro`, `fish-audio/drama-3`,
  `qwen/qwen3-tts-1.7b`, `heygen/heygen-voice-1` (e `-turbo`) com **1** clipe; `bytedance-seed/seed-audio-1-0` com **1 a 3**.
  Cada referência: até 15 MiB decodificados. Com referência, a voz (`voice`) não é enviada.
- **Nenhum modelo faz voz para voz.** O áudio de entrada dos modelos de fala serve só como referência de voz.
- Cada geração devolve o cabeçalho `X-Generation-Id`; o custo real vem de `GET /api/v1/generation?id=` (`total_cost`).
- A duração máxima de cada referência não é publicada pelo catálogo.

## Decisões

- **Capacidades vêm do catálogo, não do nome do modelo.** `packages/ai/src/speech.ts` interpreta o catálogo (cache de
  1 h) e é o único lugar com identificadores padrão (`DEFAULT_TTS_MODEL`, `SUGGESTED_CLONE_MODEL`). A tela só oferece
  clonagem, instruções e velocidade onde o modelo declara suporte.
- **Perfis de voz independentes** de personas e instâncias (`voice_profiles`): `PRESET` (voz pronta) ou `CLONE`.
  Referências ficam no bucket (`voices/<perfil>/…`), normalizadas para WAV mono 24 kHz. A voz guarda até 20
  gravações (até 5 min cada); **a cada geração, o worker junta as gravações, na ordem, numa ÚNICA referência WAV**
  (pausa de 0,3 s entre elas) até o tempo configurado por modelo (padrão 30 s, pois referências longas fizeram o Fish S2.1 "enrolar" num teste real, gerando 48 s de áudio para 78 caracteres; máx. 14 MiB, o limite da OpenRouter é
  15 MiB). A última gravação é cortada se necessário e o excedente fica de fora; a tela mostra o que entra. Isso serve
  também aos modelos de 1 clipe e evita o erro do Seed Audio, que trata vários clipes como vozes diferentes e exige
  marcações `@AudioN`. Se há transcrição em todas as gravações usadas, elas são juntadas e enviadas. Excluir a voz
  apaga as referências do bucket e do banco.
- **Autorização:** clonar exige informar de quem é a voz e confirmar a declaração; guardamos o texto, quem e quando,
  e registramos em auditoria.
- **Pausas viram silêncio real:** o texto é dividido nas marcações (`[pausa curta|média|longa|1,5s]`), cada trecho é
  gerado separadamente e o silêncio é inserido na montagem (nada é falado por engano, em qualquer modelo).
- **Geração em fila** (`voice-generation`), sem tentativa automática (custa dinheiro): QUEUED → PROCESSING → DONE/FAILED,
  com eventos, nova tentativa manual e proteção contra pedido repetido. O worker reserva a geração atomicamente.
- **Saídas:** o canônico é WAV 24 kHz; MP3, WAV, PCM e OGG/Opus são exportados sob demanda com codificação real
  (ffmpeg). Para o WhatsApp, o áudio vira a mesma mídia de mensagem de voz da Central/campanhas (`media_uploads`).
- **Custos:** só entra o `total_cost` confirmado pela OpenRouter; sem valor, aparece "não informado" (nada é estimado).
- **Agentes:** colunas `show_recording`, `voice_profile_id`, `voice_reply_mode` (nunca, sempre, quando o contato pedir
  áudio). Valem na hora, sem publicar. O agente só responde em áudio no **modo automático**; no modo de revisão o
  rascunho continua em texto. O indicador "gravando áudio" só aparece durante a geração real do áudio, e é encerrado
  sempre (sucesso, erro ou cancelamento); se a geração falhar, o agente responde em texto.
- **"Quando o contato pedir áudio"** olha só o texto escrito: o agente não transcreve áudios recebidos.
- **Conversão de voz:** sem provedor compatível. A tela e `POST /voice/conversions` dizem isso (501); nada é simulado com
  transcrição + TTS. Um provedor futuro entra como adaptador independente.
- **ffmpeg** também na imagem do **worker** (além do api): o agente gera e converte o áudio lá.

## Consequências

- Clonagem exige escolher um dos modelos acima; a qualidade do português em cada um só se confirma com a chave real.
- Gerar áudio custa créditos da OpenRouter; cada trecho entre pausas é uma chamada.
- O recebimento no celular (onda, duração, "gravado no microfone") e o indicador de gravação dependem do WhatsApp real.

- **Proteção contra áudio que "enrola":** se o áudio gerado é muito mais longo do que o texto justifica (~13 caracteres/s + pausas, com folga), a geração falha com orientação em vez de entregar o áudio (e o agente responde em texto). A transcrição de cada gravação é opcional na tela e melhora a clonagem em modelos que a usam.
