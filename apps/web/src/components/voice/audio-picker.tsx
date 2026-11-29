'use client';
import { useState } from 'react';
import type { MediaUploadDTO } from '@multizap/shared';
import { Alert, Button, EmptyState, Modal, Spinner } from '@multizap/ui';
import { formatDuration } from '@/lib/media';
import { generationFileUrl, prepareGeneratedVoice, useVoiceGenerations } from '@/lib/voice';

/**
 * Escolha de um áudio da biblioteca do Laboratório de Vozes. O áudio é convertido em mensagem de
 * voz (OGG/Opus) e volta como mídia pronta, igual a um áudio enviado pelo administrador.
 */
export function GeneratedAudioPicker({
  onPick,
  onClose,
}: {
  onPick: (media: MediaUploadDTO) => void;
  onClose: () => void;
}) {
  const list = useVoiceGenerations({ status: 'DONE', pageSize: 30 });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      const r = await prepareGeneratedVoice(id);
      onPick(r.media);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(null);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title="Biblioteca de áudios"
      description="Áudios gerados no Laboratório de Vozes. O escolhido é enviado como mensagem de voz."
      className="w-[min(94vw,640px)]"
    >
      <div className="space-y-3">
        {error && <Alert tone="danger">{error}</Alert>}
        {list.isLoading ? (
          <div className="grid h-24 place-items-center">
            <Spinner />
          </div>
        ) : !list.data?.items.length ? (
          <EmptyState
            title="Nenhum áudio gerado"
            description="Gere um áudio em MultiZap AI → Laboratório de Vozes."
          />
        ) : (
          <ul className="max-h-[60vh] space-y-2 overflow-y-auto">
            {list.data.items.map((g) => (
              <li key={g.id} className="rounded-lg border border-border bg-bg-soft p-2">
                <div className="mb-1 flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{g.name}</p>
                    <p className="truncate text-xs text-muted">
                      {g.profileName ?? 'Voz excluída'} · {formatDuration(g.seconds)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    loading={busy === g.id}
                    disabled={!!busy}
                    onClick={() => void choose(g.id)}
                  >
                    Usar
                  </Button>
                </div>
                {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                <audio
                  src={generationFileUrl(g.id)}
                  controls
                  preload="none"
                  className="h-9 w-full"
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
