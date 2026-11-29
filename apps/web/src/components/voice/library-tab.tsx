'use client';
import { useState } from 'react';
import { Download, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { VOICE_EXPORT_FORMATS, type VoiceGenerationDTO } from '@multizap/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  Select,
  Spinner,
} from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import { generationFileUrl, useVoiceGenerations, useVoiceMutation } from '@/lib/voice';

const STATUS_TONE = {
  QUEUED: 'neutral',
  PROCESSING: 'info',
  DONE: 'success',
  FAILED: 'danger',
} as const;
const STATUS_LABEL = {
  QUEUED: 'Na fila',
  PROCESSING: 'Gerando',
  DONE: 'Pronto',
  FAILED: 'Erro',
} as const;
const SOURCE_LABEL: Record<string, string> = { lab: 'Gerador', sample: 'Amostra', agent: 'Agente' };

function RenameModal({ g, onClose }: { g: VoiceGenerationDTO; onClose: () => void }) {
  const [name, setName] = useState(g.name);
  const m = useVoiceMutation();
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title="Renomear áudio"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={!name.trim()}
            onClick={() =>
              m.mutate(
                { path: `/voice/generations/${g.id}`, method: 'PATCH', json: { name } },
                { onSuccess: onClose },
              )
            }
          >
            Salvar
          </Button>
        </>
      }
    >
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={120}
        aria-label="Nome do áudio"
      />
    </Modal>
  );
}

/** Biblioteca de áudios gerados: tocar, baixar, renomear, excluir e tentar de novo. */
export function LibraryTab() {
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const list = useVoiceGenerations({ status: status || undefined, page, pageSize: 10 });
  const mutate = useVoiceMutation();
  const [rename, setRename] = useState<VoiceGenerationDTO | null>(null);
  const [del, setDel] = useState<VoiceGenerationDTO | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Select
          aria-label="Filtrar por situação"
          className="w-48"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">Todos</option>
          <option value="DONE">Prontos</option>
          <option value="FAILED">Com erro</option>
          <option value="QUEUED">Na fila</option>
        </Select>
        <p className="text-xs text-muted">
          Para enviar pela Central de Mensagens ou usar em campanhas, escolha o áudio na “Biblioteca
          de áudios” do compositor / da campanha.
        </p>
      </div>
      {list.isLoading ? (
        <div className="grid h-32 place-items-center">
          <Spinner />
        </div>
      ) : !list.data?.items.length ? (
        <EmptyState
          title="Nenhum áudio gerado"
          description="Os áudios gerados ficam salvos aqui."
        />
      ) : (
        <div className="space-y-3">
          {list.data.items.map((g) => (
            <Card key={g.id} className="space-y-2 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 flex-1 truncate text-sm font-medium">{g.name}</p>
                <Badge tone={STATUS_TONE[g.status]}>{STATUS_LABEL[g.status]}</Badge>
                <Badge tone="neutral">{SOURCE_LABEL[g.source] ?? g.source}</Badge>
              </div>
              <p className="text-xs text-muted">
                {g.profileName ?? 'Voz excluída'} · {g.modelId} · {formatDateTime(g.createdAt)}
                {g.seconds ? ` · ${g.seconds}s` : ''}
                {g.size ? ` · ${(g.size / 1024).toFixed(0)} KB` : ''}
                {g.costUsd !== null ? ` · US$ ${g.costUsd.toFixed(4)}` : ''}
              </p>
              {g.text && <p className="line-clamp-2 text-xs text-subtle">{g.text}</p>}
              {g.status === 'FAILED' && <Alert tone="danger">{g.error}</Alert>}
              {g.status === 'DONE' && (
                // eslint-disable-next-line jsx-a11y/media-has-caption
                <audio
                  src={generationFileUrl(g.id)}
                  controls
                  preload="none"
                  className="h-9 w-full"
                />
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                {g.status === 'DONE' &&
                  VOICE_EXPORT_FORMATS.map((f) => (
                    <a
                      key={f}
                      href={generationFileUrl(g.id, f, true)}
                      download
                      className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted hover:text-fg"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden /> {f.toUpperCase()}
                    </a>
                  ))}
                {g.status === 'FAILED' && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => mutate.mutate({ path: `/voice/generations/${g.id}/retry` })}
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden /> Tentar de novo
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Renomear"
                  onClick={() => setRename(g)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Excluir áudio"
                  disabled={g.status === 'PROCESSING'}
                  onClick={() => setDel(g)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </Card>
          ))}
          <div className="flex items-center justify-between text-xs text-muted">
            <span>{list.data.total} áudio(s)</span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                Anterior
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={page * list.data.pageSize >= list.data.total}
                onClick={() => setPage(page + 1)}
              >
                Próxima
              </Button>
            </div>
          </div>
        </div>
      )}
      {rename && <RenameModal g={rename} onClose={() => setRename(null)} />}
      {del && (
        <Modal
          open
          onOpenChange={(o) => !o && setDel(null)}
          title="Excluir áudio"
          description={`“${del.name}” será apagado da biblioteca. Mensagens já enviadas com ele não são afetadas.`}
          footer={
            <>
              <Button variant="ghost" onClick={() => setDel(null)}>
                Cancelar
              </Button>
              <Button
                variant="danger"
                loading={mutate.isPending}
                onClick={() =>
                  mutate.mutate(
                    { path: `/voice/generations/${del.id}`, method: 'DELETE' },
                    { onSuccess: () => setDel(null) },
                  )
                }
              >
                Excluir
              </Button>
            </>
          }
        >
          {mutate.error && <Alert tone="danger">{(mutate.error as Error).message}</Alert>}
        </Modal>
      )}
    </div>
  );
}
