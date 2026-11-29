'use client';
import { useEffect, useRef, useState } from 'react';
import { AudioLines, Image as ImageIcon, Mic, X } from 'lucide-react';
import type { MediaUploadDTO } from '@multizap/shared';
import { Spinner, cn } from '@multizap/ui';
import { AUDIO_ACCEPT, IMAGE_ACCEPT, discardMedia, formatDuration, uploadMedia } from '@/lib/media';

export interface MediaAttachState {
  media: MediaUploadDTO | null;
  /** Arquivo local da imagem escolhida (miniatura sem nova requisição). */
  previewUrl: string | null;
  busy: boolean;
  progress: number;
  error: string | null;
}

/**
 * Controle de anexo (imagem e/ou mensagem de voz): seleção, envio com progresso,
 * conversão no servidor e pré-visualização. Reaproveitado na Central e nas campanhas.
 */
export function useMediaAttach(kinds: ('image' | 'voice')[]) {
  const [state, setState] = useState<MediaAttachState>({
    media: null,
    previewUrl: null,
    busy: false,
    progress: 0,
    error: null,
  });
  const abortRef = useRef<(() => void) | null>(null);
  const previewRef = useRef<string | null>(null);

  const revoke = () => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = null;
  };
  useEffect(() => () => revoke(), []);

  const pick = async (file: File, kind: 'image' | 'voice') => {
    if (!kinds.includes(kind)) return;
    if (state.media) discardMedia(state.media.id);
    revoke();
    const previewUrl = kind === 'image' ? URL.createObjectURL(file) : null;
    previewRef.current = previewUrl;
    setState({ media: null, previewUrl, busy: true, progress: 0, error: null });
    const up = uploadMedia(file, kind, (progress) => setState((s) => ({ ...s, progress })));
    abortRef.current = up.abort;
    try {
      const media = await up.promise;
      setState({ media, previewUrl, busy: false, progress: 100, error: null });
    } catch (err) {
      revoke();
      setState({
        media: null,
        previewUrl: null,
        busy: false,
        progress: 0,
        error: (err as Error).message,
      });
    } finally {
      abortRef.current = null;
    }
  };

  /** Usa uma mídia já pronta (ex.: áudio da biblioteca do Laboratório de Vozes). */
  const adopt = (media: MediaUploadDTO) => {
    abortRef.current?.();
    if (state.media && state.media.id !== media.id) discardMedia(state.media.id);
    revoke();
    setState({ media, previewUrl: null, busy: false, progress: 100, error: null });
  };

  /** Remove o anexo; `discard` apaga o rascunho no servidor (não use após enviar). */
  const clear = (discard = true) => {
    abortRef.current?.();
    if (discard && state.media) discardMedia(state.media.id);
    revoke();
    setState({ media: null, previewUrl: null, busy: false, progress: 0, error: null });
  };

  return { ...state, pick, clear, adopt };
}

/** Botões de anexo, no estilo dos botões do compositor. */
export function AttachButtons({
  kinds,
  disabled,
  onPick,
  onLibrary,
}: {
  kinds: ('image' | 'voice')[];
  disabled?: boolean;
  onPick: (file: File, kind: 'image' | 'voice') => void;
  /** Abre a biblioteca de áudios gerados (Laboratório de Vozes). */
  onLibrary?: () => void;
}) {
  const imageRef = useRef<HTMLInputElement>(null);
  const voiceRef = useRef<HTMLInputElement>(null);
  const btn =
    'grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-bg-soft text-muted transition-colors hover:border-border-strong hover:text-fg disabled:opacity-50';
  const onChange = (kind: 'image' | 'voice') => (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) onPick(f, kind);
  };
  return (
    <>
      {kinds.includes('image') && (
        <>
          <input
            ref={imageRef}
            type="file"
            accept={IMAGE_ACCEPT}
            className="hidden"
            onChange={onChange('image')}
            aria-label="Escolher imagem"
          />
          <button
            type="button"
            className={btn}
            disabled={disabled}
            onClick={() => imageRef.current?.click()}
            title="Anexar imagem"
            aria-label="Anexar imagem"
          >
            <ImageIcon className="h-4 w-4" />
          </button>
        </>
      )}
      {kinds.includes('voice') && (
        <>
          <input
            ref={voiceRef}
            type="file"
            accept={AUDIO_ACCEPT}
            className="hidden"
            onChange={onChange('voice')}
            aria-label="Escolher áudio"
          />
          <button
            type="button"
            className={btn}
            disabled={disabled}
            onClick={() => voiceRef.current?.click()}
            title="Enviar áudio como mensagem de voz"
            aria-label="Enviar áudio como mensagem de voz"
          >
            <Mic className="h-4 w-4" />
          </button>
        </>
      )}
      {kinds.includes('voice') && onLibrary && (
        <button
          type="button"
          className={btn}
          disabled={disabled}
          onClick={onLibrary}
          title="Biblioteca de áudios gerados"
          aria-label="Biblioteca de áudios gerados"
        >
          <AudioLines className="h-4 w-4" />
        </button>
      )}
    </>
  );
}

/** Pré-visualização do anexo: miniatura da imagem ou player da mensagem de voz, com remover. */
export function AttachPreview({
  state,
  onRemove,
  className,
}: {
  state: MediaAttachState;
  onRemove: () => void;
  className?: string;
}) {
  const { media, previewUrl, busy, progress } = state;
  if (!busy && !media) return null;
  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-lg border border-border bg-surface-2 p-2',
        className,
      )}
    >
      {previewUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={previewUrl}
          alt="Prévia da imagem"
          className="h-14 w-14 rounded-md object-cover"
        />
      )}
      <div className="min-w-0 flex-1">
        {busy ? (
          <p className="flex items-center gap-2 text-xs text-muted" role="status">
            <Spinner />
            {progress < 100 ? `Enviando… ${progress}%` : 'Processando o arquivo…'}
          </p>
        ) : media ? (
          <>
            <p className="truncate text-xs font-medium">
              {media.kind === 'VOICE'
                ? `Mensagem de voz · ${formatDuration(media.seconds)}`
                : media.fileName}
            </p>
            {media.kind === 'VOICE' && (
              <>
                <p className="mb-1 truncate text-[11px] text-subtle">{media.fileName}</p>
                {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                <audio
                  src={`/api/media/${media.id}/file`}
                  controls
                  preload="metadata"
                  className="h-9 w-full max-w-xs"
                  aria-label="Pré-escuta da mensagem de voz"
                />
              </>
            )}
          </>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onRemove}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-3 hover:text-fg"
        aria-label={busy ? 'Cancelar envio do arquivo' : 'Remover anexo'}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
