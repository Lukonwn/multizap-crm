'use client';
import { useEffect, useRef, useState } from 'react';
import { AudioLines, Download, RefreshCw } from 'lucide-react';
import {
  MAX_VOICE_TEXT_LENGTH,
  VOICE_EXPORT_FORMATS,
  type VoiceGenerationDTO,
} from '@multizap/shared';
import { Alert, Badge, Button, Card, Field, Select, Spinner } from '@multizap/ui';
import {
  generationFileUrl,
  useVoiceGeneration,
  useVoiceModels,
  useVoiceMutation,
  useVoiceProfiles,
} from '@/lib/voice';
import { Textarea } from '@/components/ai/textarea';

const PAUSES = [
  { tag: '[pausa curta]', label: 'Pausa curta' },
  { tag: '[pausa média]', label: 'Pausa média' },
  { tag: '[pausa longa]', label: 'Pausa longa' },
];
const FORMAT_LABEL: Record<(typeof VOICE_EXPORT_FORMATS)[number], string> = {
  mp3: 'MP3',
  wav: 'WAV',
  pcm: 'PCM',
  ogg: 'OGG/Opus',
};

export function GeneratorTab({
  initialProfileId,
  onOpenLibrary,
}: {
  initialProfileId: string | null;
  onOpenLibrary: () => void;
}) {
  const models = useVoiceModels();
  const profiles = useVoiceProfiles();
  const start = useVoiceMutation<{ generation: VoiceGenerationDTO; duplicate: boolean }>();
  const ready = (profiles.data?.items ?? []).filter((p) => p.status === 'READY');
  const [profileId, setProfileId] = useState(initialProfileId ?? '');
  const [text, setText] = useState('');
  const [style, setStyle] = useState('');
  const [custom, setCustom] = useState('');
  const [speed, setSpeed] = useState('1');
  const [genId, setGenId] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gen = useVoiceGeneration(genId);
  const g = gen.data?.generation;

  useEffect(() => {
    if (!profileId && ready[0]) setProfileId(ready[0].id);
  }, [ready, profileId]);
  useEffect(() => {
    if (initialProfileId) setProfileId(initialProfileId);
  }, [initialProfileId]);

  const profile = ready.find((p) => p.id === profileId);
  const model = models.data?.models.find((m) => m.id === profile?.modelId);

  const insert = (tag: string) => {
    const el = area.current;
    const pos = el?.selectionStart ?? text.length;
    const next = `${text.slice(0, pos)}${pos > 0 && !/\s$/.test(text.slice(0, pos)) ? ' ' : ''}${tag} ${text.slice(pos)}`;
    setText(next.slice(0, MAX_VOICE_TEXT_LENGTH));
    el?.focus();
  };

  const generate = () =>
    start.mutate(
      {
        path: '/voice/generate',
        json: {
          profileId,
          text,
          ...(model?.supportsInstructions && style && { style }),
          ...(model?.supportsInstructions && custom.trim() && { instructions: custom.trim() }),
          ...(model?.speed && Number(speed) !== 1 && { speed: Number(speed) }),
        },
      },
      { onSuccess: (r) => setGenId(r.generation.id) },
    );
  const busy = g?.status === 'QUEUED' || g?.status === 'PROCESSING';

  if (profiles.isLoading || models.isLoading)
    return (
      <div className="grid h-40 place-items-center">
        <Spinner />
      </div>
    );
  if (!ready.length)
    return (
      <Alert tone="info">
        Nenhuma voz disponível. Crie uma voz na aba “Vozes” (e adicione as referências, se for
        clonada).
      </Alert>
    );

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Card className="space-y-4 p-4">
        <Field label="Voz" htmlFor="g-voice">
          <Select id="g-voice" value={profileId} onChange={(e) => setProfileId(e.target.value)}>
            {ready.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {p.modelName ?? p.modelId}
              </option>
            ))}
          </Select>
        </Field>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label htmlFor="g-text" className="text-xs font-medium text-muted">
              Texto
            </label>
            <div className="flex flex-wrap gap-1">
              {PAUSES.map((p) => (
                <button
                  key={p.tag}
                  type="button"
                  onClick={() => insert(p.tag)}
                  className="rounded-md border border-border px-2 py-0.5 text-[11px] text-muted hover:text-fg"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <Textarea
            id="g-text"
            ref={area}
            rows={8}
            value={text}
            maxLength={MAX_VOICE_TEXT_LENGTH}
            onChange={(e) => setText(e.target.value)}
            placeholder="Oi, tudo bem? [pausa curta] Passei aqui para te contar uma novidade."
          />
          <p className="mt-1 flex justify-between text-xs text-subtle">
            <span>As marcações de pausa viram silêncio real; não são faladas.</span>
            <span className="tabular-nums">
              {text.length}/{MAX_VOICE_TEXT_LENGTH}
            </span>
          </p>
        </div>
        {model?.supportsInstructions ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Interpretação" htmlFor="g-style">
              <Select id="g-style" value={style} onChange={(e) => setStyle(e.target.value)}>
                <option value="">{profile?.style ? 'Padrão da voz' : 'Natural'}</option>
                {models.data?.styles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Instruções livres (opcional)" htmlFor="g-custom">
              <Textarea
                id="g-custom"
                rows={1}
                value={custom}
                maxLength={1000}
                onChange={(e) => setCustom(e.target.value)}
                placeholder="Ex.: voz sorridente, um pouco mais lenta"
              />
            </Field>
          </div>
        ) : (
          <p className="text-xs text-muted">
            Este modelo não aceita instruções de interpretação (estilo, emoção); o texto é lido como
            escrito.
          </p>
        )}
        {model?.speed && (
          <Field label={`Velocidade: ${speed}×`} htmlFor="g-speed">
            <input
              id="g-speed"
              type="range"
              min={model.speed.min}
              max={model.speed.max}
              step={0.05}
              value={speed}
              onChange={(e) => setSpeed(e.target.value)}
              className="w-full"
            />
          </Field>
        )}
        {start.error && <Alert tone="danger">{(start.error as Error).message}</Alert>}
        <Button
          onClick={generate}
          loading={start.isPending || busy}
          disabled={!text.trim() || !profileId}
        >
          <AudioLines className="h-4 w-4" aria-hidden /> {busy ? 'Gerando…' : 'Gerar áudio'}
        </Button>
      </Card>

      <Card className="space-y-3 p-4">
        <p className="text-sm font-semibold">Resultado</p>
        {!g && <p className="text-sm text-muted">O áudio gerado aparece aqui.</p>}
        {busy && (
          <p className="flex items-center gap-2 text-sm text-muted" role="status">
            <Spinner /> {g!.status === 'QUEUED' ? 'Na fila…' : 'Gerando o áudio…'}
          </p>
        )}
        {g?.status === 'FAILED' && (
          <>
            <Alert tone="danger">{g.error}</Alert>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => start.mutate({ path: `/voice/generations/${g.id}/retry` })}
            >
              <RefreshCw className="h-4 w-4" aria-hidden /> Tentar de novo
            </Button>
          </>
        )}
        {g?.status === 'DONE' && (
          <>
            <p className="text-xs text-muted">
              {g.name} · {g.seconds}s
              {g.costUsd !== null
                ? ` · US$ ${g.costUsd.toFixed(4)}`
                : ' · custo ainda não informado'}
            </p>
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <audio src={generationFileUrl(g.id)} controls className="w-full" />
            <div className="flex flex-wrap gap-1.5">
              {VOICE_EXPORT_FORMATS.map((f) => (
                <a
                  key={f}
                  href={generationFileUrl(g.id, f, true)}
                  download
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted hover:text-fg"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden /> {FORMAT_LABEL[f]}
                </a>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="success">Salvo na biblioteca</Badge>
              <Button variant="secondary" size="sm" onClick={generate} loading={start.isPending}>
                <RefreshCw className="h-4 w-4" aria-hidden /> Gerar novamente
              </Button>
              <Button variant="ghost" size="sm" onClick={onOpenLibrary}>
                Ver biblioteca
              </Button>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
