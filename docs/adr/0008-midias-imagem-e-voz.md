# ADR 0008 — Envio de imagens e mensagens de voz

Status: aceito

## Contexto

A Central de Mensagens só enviava texto e as campanhas só texto + imagem da biblioteca. Era preciso enviar
imagens pela Central, enviar áudios como **mensagem de voz nativa** (aparece como gravada no microfone, não como
arquivo anexado), baixar áudios recebidos/enviados e usar voz nas campanhas.

## Decisões

- **Voz nativa exige OGG/Opus.** O Baileys 7.0.0-rc14 envia `audio` com `ptt: true`, `seconds` e `waveform`, mas
  só o OGG/Opus vira mensagem de voz. MP3, M4A, WAV e WebM são **convertidos de verdade** com ffmpeg
  (`libopus`, mono, 48 kHz, 32 kbps); nunca renomeados.
- **A conversão roda no serviço `api`**, no upload, e o gateway só envia o arquivo pronto. Assim o ffmpeg é
  instalado apenas na imagem do `api` (`apt-get install ffmpeg` no Dockerfile). O gateway não muda de imagem.
- **Onda (waveform) e duração** vêm do mesmo ffmpeg (PCM 8 kHz → 64 barras 0–100 e duração real). Não se usa o
  pacote opcional `audio-decode` do Baileys, evitando dependência nova.
- **Validação pelo conteúdo** (magic bytes), não pela extensão ou MIME informados. Limites configuráveis:
  `MAX_MEDIA_IMAGE_MB` (10), `MAX_MEDIA_AUDIO_MB` (16), `MAX_MEDIA_AUDIO_MIN` (15). Conversão com _timeout_ de 60 s,
  diretório temporário próprio (`0600`) e sempre removido.
- **Persistência no bucket** (`media/out/…`), nunca em disco do container. A tabela `media_uploads` guarda o tipo,
  a duração, a onda, o tamanho e o hash do arquivo original. `Message` ganhou `media_mime`, `media_seconds`,
  `media_size` e `media_name` (nulos para mensagens antigas).
- **Rascunho → enviado.** O upload cria um rascunho (`consumed_at` nulo) que pode ser pré-visualizado e descartado.
  Enviar (ou usar em campanha) marca `consumed_at` de forma atômica: cada mídia só é enviada **uma vez**
  (duplo clique ou requisições simultâneas resultam em um envio e um 409). Rascunhos não usados são apagados após
  24 h pela limpeza do worker; mídias consumidas são permanentes porque o histórico depende delas.
- **Campanhas:** `campaigns.voice_id`. A voz é enviada como **mensagem separada, depois do texto/imagem** (o
  WhatsApp não permite legenda em mensagem de voz). Só voz também é aceito. Se a voz falhar depois do texto, o
  destinatário fica `FAILED` com aviso e **não** é reenviado automaticamente (evita duplicar o texto). Fila,
  agendamento, segmentação, consentimento e descadastro não mudam; campanhas sem voz seguem o caminho anterior.
- **Download protegido** em `GET /messages/:id/media?download=1`: exige sessão, nome de arquivo sanitizado,
  `nosniff` e CSP restritiva; não expõe chaves do bucket. Mídia que saiu do bucket responde 410 com mensagem
  clara; a tela exibe o aviso em vez de simular um download.

## Consequências

- A imagem do `api` fica ~100 MB maior (ffmpeg). Sem ffmpeg, o upload de áudio responde 503 com mensagem clara e
  todo o resto continua funcionando.
- Mensagens recebidas só têm a mídia baixada pelo gateway enquanto ele conseguir baixar do WhatsApp; mídias antigas
  podem não existir mais (avisado na tela).
- A reprodução no celular do destinatário depende do WhatsApp real e não pôde ser testada neste ambiente.
