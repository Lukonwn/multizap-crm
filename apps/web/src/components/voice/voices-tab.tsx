'use client';
import { useRef, useState } from 'react';
import { AudioLines, Copy, FlaskConical, Mic, Pencil, Plus, Trash2, Upload, X } from 'lucide-react';
import {
  MAX_REFERENCE_FILES,
  type SpeechModelDTO,
  type VoiceGenerationDTO,
  type VoiceModelsDTO,
  type VoiceProfileDTO,
} from '@multizap/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Spinner,
} from '@multizap/ui';
import { api, ApiError } from '@/lib/api';
import { AUDIO_ACCEPT, formatDuration } from '@/lib/media';
import {
  generationFileUrl,
  uploadReferences,
  useVoiceGeneration,
  useVoiceModels,
  useVoiceMutation,
  useVoiceProfiles,
} from '@/lib/voice';
import { ConfirmNameModal } from '@/components/ai/confirm-name-modal';
import { Textarea } from '@/components/ai/textarea';

const STATUS_TONE = {
  READY: 'success',
  NEEDS_REFERENCE: 'warning',
  MODEL_UNAVAILABLE: 'danger',
  UNKNOWN: 'neutral',
} as const;
const STATUS_LABEL = {
  READY: 'Disponível',
  NEEDS_REFERENCE: 'Sem referência',
  MODEL_UNAVAILABLE: 'Modelo indisponível',
  UNKNOWN: 'Verificando',
} as const;

/** Boas práticas de gravação, exibidas junto do envio das referências. */
const GUIDE = [
  'Voz clara, em ambiente silencioso e sem música de fundo.',
  'Fala natural, no ritmo e no tom que o agente deve usar.',
  'Uma ou várias gravações, conforme o limite do modelo escolhido.',
  'Evite ruído, eco, estouro de volume e trechos com várias pessoas falando.',
];

function ProfileModal({
  profile,
  models,
  authorizationText,
  onClose,
  onSaved,
}: {
  profile: VoiceProfileDTO | null;
  models: VoiceModelsDTO;
  authorizationText: string;
  onClose: () => void;
  onSaved: (p: VoiceProfileDTO) => void;
}) {
  const save = useVoiceMutation<{ profile: VoiceProfileDTO }>();
  const editing = !!profile;
  const [kind, setKind] = useState<'PRESET' | 'CLONE'>(profile?.kind ?? 'PRESET');
  const enabled = models.models.filter((m) => m.enabled);
  const pool = enabled.filter((m) => (kind === 'CLONE' ? m.cloning.supported : true));
  const [modelId, setModelId] = useState(
    profile?.modelId ??
      (kind === 'CLONE' ? models.defaults.clone : models.defaults.tts) ??
      pool[0]?.id ??
      '',
  );
  const model: SpeechModelDTO | undefined = models.models.find((m) => m.id === modelId);
  const [name, setName] = useState(profile?.name ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [presetVoice, setPresetVoice] = useState(profile?.presetVoice ?? model?.voices[0] ?? '');
  const [accent, setAccent] = useState<string>(profile?.accent ?? 'pt-BR');
  const [style, setStyle] = useState(profile?.style ?? '');
  const [instructions, setInstructions] = useState(profile?.instructions ?? '');
  const [owner, setOwner] = useState(profile?.voiceOwner ?? '');
  const [accepted, setAccepted] = useState(false);
  const fields = save.error instanceof ApiError ? (save.error.fields ?? {}) : {};

  const changeKind = (k: 'PRESET' | 'CLONE') => {
    setKind(k);
    const next = (k === 'CLONE' ? models.defaults.clone : models.defaults.tts) ?? '';
    setModelId(next);
    setPresetVoice(models.models.find((m) => m.id === next)?.voices[0] ?? '');
  };

  const submit = () =>
    save.mutate(
      editing
        ? {
            path: `/voice/profiles/${profile!.id}`,
            method: 'PATCH',
            json: {
              name,
              description: description || null,
              accent,
              style: style || null,
              instructions: instructions || null,
              ...(kind === 'PRESET' && { presetVoice: presetVoice || null }),
            },
          }
        : {
            path: '/voice/profiles',
            json: {
              name,
              description: description || null,
              kind,
              modelId,
              presetVoice: kind === 'PRESET' ? presetVoice || null : null,
              accent,
              style: style || null,
              instructions: instructions || null,
              ...(kind === 'CLONE' && { voiceOwner: owner, authorizationAccepted: accepted }),
            },
          },
      { onSuccess: (r) => onSaved(r.profile) },
    );

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={editing ? 'Editar voz' : 'Adicionar voz'}
      description={
        editing ? undefined : 'Escolha uma voz pronta do modelo ou clone uma voz autorizada.'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={submit} loading={save.isPending} disabled={!name.trim()}>
            {editing ? 'Salvar' : 'Criar voz'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.error && !Object.keys(fields).length && (
          <Alert tone="danger">{(save.error as Error).message}</Alert>
        )}
        {!editing && (
          <Field label="Tipo de voz" htmlFor="v-kind">
            <Select
              id="v-kind"
              value={kind}
              onChange={(e) => changeKind(e.target.value as 'PRESET' | 'CLONE')}
            >
              <option value="PRESET">Voz pronta do modelo</option>
              <option value="CLONE">Voz clonada (por gravações de referência)</option>
            </Select>
          </Field>
        )}
        <Field label="Nome" htmlFor="v-name" error={fields.name?.[0]}>
          <Input
            id="v-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
          />
        </Field>
        <Field label="Descrição (opcional)" htmlFor="v-desc">
          <Input
            id="v-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={500}
          />
        </Field>
        <Field
          label="Modelo de fala"
          htmlFor="v-model"
          hint={
            kind === 'CLONE'
              ? 'Só aparecem modelos que aceitam clonagem por referência.'
              : model && !model.supportsInstructions
                ? 'Este modelo não aceita instruções de interpretação.'
                : undefined
          }
        >
          <Select
            id="v-model"
            value={modelId}
            disabled={editing}
            onChange={(e) => {
              setModelId(e.target.value);
              setPresetVoice(models.models.find((m) => m.id === e.target.value)?.voices[0] ?? '');
            }}
          >
            {pool.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Select>
        </Field>
        {kind === 'PRESET' && model && (
          <Field label="Voz" htmlFor="v-voice" error={fields.presetVoice?.[0]}>
            {model.voicesPublished ? (
              <Select
                id="v-voice"
                value={presetVoice}
                onChange={(e) => setPresetVoice(e.target.value)}
              >
                {model.voices.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </Select>
            ) : (
              <Input
                id="v-voice"
                value={presetVoice}
                onChange={(e) => setPresetVoice(e.target.value)}
                placeholder="Opcional: o modelo não publica a lista de vozes"
              />
            )}
          </Field>
        )}
        {model?.supportsInstructions ? (
          <Field
            label="Idioma e sotaque"
            htmlFor="v-accent"
            hint="Pedido ao modelo em toda geração desta voz. Escreva o texto em português do Brasil também (você, ônibus, celular)."
          >
            <Select id="v-accent" value={accent} onChange={(e) => setAccent(e.target.value)}>
              {models.accents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          model && (
            <p className="text-xs text-muted">
              Este modelo não aceita instruções: o sotaque segue a gravação de referência (grave em
              português do Brasil) e o texto.
            </p>
          )
        )}
        {model?.supportsInstructions && (
          <>
            <Field label="Interpretação padrão" htmlFor="v-style">
              <Select id="v-style" value={style} onChange={(e) => setStyle(e.target.value)}>
                <option value="">Sem estilo definido</option>
                {models.styles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Instruções de interpretação (opcional)" htmlFor="v-instr">
              <Textarea
                id="v-instr"
                rows={2}
                value={instructions}
                maxLength={1000}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="Ex.: fale devagar, com sotaque paulista e voz sorridente."
              />
            </Field>
          </>
        )}
        {kind === 'CLONE' && !editing && (
          <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-3">
            <Field label="De quem é a voz?" htmlFor="v-owner" error={fields.voiceOwner?.[0]}>
              <Input
                id="v-owner"
                value={owner}
                onChange={(e) => setOwner(e.target.value)}
                maxLength={120}
              />
            </Field>
            <label className="flex items-start gap-2 text-xs">
              <input
                type="checkbox"
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
                className="mt-0.5"
              />
              <span>{authorizationText}</span>
            </label>
            {fields.authorizationAccepted && (
              <p role="alert" className="text-xs text-danger">
                {fields.authorizationAccepted[0]}
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function ReferencesModal({ id, onClose }: { id: string; onClose: () => void }) {
  const profiles = useVoiceProfiles();
  const profile = profiles.data?.items.find((p) => p.id === id);
  const mutate = useVoiceMutation();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState(0);
  const [msgs, setMsgs] = useState<{ tone: 'danger' | 'warning'; text: string }[]>([]);
  if (!profile) return null;
  const full = profile.references.length >= MAX_REFERENCE_FILES;

  const send = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    setPct(0);
    setMsgs([]);
    try {
      const r = await uploadReferences(id, files, setPct);
      setMsgs([
        ...r.rejected.map((x) => ({ tone: 'danger' as const, text: `${x.name}: ${x.error}` })),
        ...Object.values(r.warnings)
          .flat()
          .map((w) => ({ tone: 'warning' as const, text: w })),
      ]);
    } catch (err) {
      setMsgs([{ tone: 'danger', text: (err as Error).message }]);
    } finally {
      setBusy(false);
      await profiles.refetch();
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Referências — ${profile.name}`}
      description={`Envie quantas gravações quiser (até ${MAX_REFERENCE_FILES}). Ao gerar, o MultiZap junta tudo automaticamente em uma única referência no padrão do modelo (${profile.modelName ?? profile.modelId}).`}
      className="w-[min(94vw,640px)]"
    >
      <div className="space-y-4">
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted">
          {GUIDE.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
        <BudgetControl profile={profile} />
        {msgs.map((m, i) => (
          <Alert key={i} tone={m.tone}>
            {m.text}
          </Alert>
        ))}
        <input
          ref={input}
          type="file"
          multiple
          accept={AUDIO_ACCEPT}
          className="hidden"
          aria-label="Escolher gravações de referência"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            void send(files);
          }}
        />
        <Button variant="secondary" disabled={busy || full} onClick={() => input.current?.click()}>
          <Upload className="h-4 w-4" aria-hidden />{' '}
          {full ? 'Limite de referências atingido' : 'Enviar gravações'}
        </Button>
        {busy && (
          <p className="flex items-center gap-2 text-xs text-muted" role="status">
            <Spinner /> {pct < 100 ? `Enviando… ${pct}%` : 'Validando e convertendo…'}
          </p>
        )}
        {profile.references.length === 0 ? (
          <p className="text-sm text-muted">Nenhuma gravação ainda.</p>
        ) : (
          <ul className="space-y-2">
            {profile.references.map((r) => (
              <li key={r.id} className="rounded-lg border border-border bg-bg-soft p-2">
                <div className="mb-1 flex items-center gap-2">
                  <span className="flex-1 truncate text-sm">{r.originalName}</span>
                  <span className="text-xs text-muted">{formatDuration(r.seconds)}</span>
                  <Badge
                    tone={
                      r.use === 'full' ? 'success' : r.use === 'partial' ? 'warning' : 'neutral'
                    }
                    title={
                      r.use === 'unused'
                        ? 'Passou do tempo máximo: não entra na referência.'
                        : r.use === 'partial'
                          ? `Entra cortada (${r.usedSeconds.toFixed(0)} s).`
                          : 'Entra inteira na referência.'
                    }
                  >
                    {r.use === 'full'
                      ? 'Usada'
                      : r.use === 'partial'
                        ? 'Cortada'
                        : 'Fora do limite'}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remover ${r.originalName}`}
                    onClick={() =>
                      mutate.mutate({
                        path: `/voice/profiles/${id}/references/${r.id}`,
                        method: 'DELETE',
                      })
                    }
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
                <Transcript profileId={id} refId={r.id} initial={r.transcript} />
                {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                <audio
                  src={`/api/voice/references/${r.id}/file`}
                  controls
                  preload="none"
                  className="h-9 w-full"
                  aria-label={`Reprodução de ${r.originalName}`}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}

/** Transcrição opcional da gravação (alguns modelos usam para clonar melhor). */
function Transcript({
  profileId,
  refId,
  initial,
}: {
  profileId: string;
  refId: string;
  initial: string | null;
}) {
  const mutate = useVoiceMutation();
  const [text, setText] = useState(initial ?? '');
  return (
    <Textarea
      rows={1}
      value={text}
      maxLength={2000}
      aria-label="Transcrição da gravação (opcional)"
      placeholder="Transcrição do que é dito nesta gravação (opcional, melhora a clonagem)"
      className="mb-1 text-xs"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if ((initial ?? '') !== text.trim())
          mutate.mutate({
            path: `/voice/profiles/${profileId}/references/${refId}`,
            method: 'PATCH',
            json: { transcript: text.trim() || null },
          });
      }}
    />
  );
}

/** Tempo máximo de gravações juntadas na referência (ajuste do modelo) e quanto está sendo usado. */
function BudgetControl({ profile }: { profile: VoiceProfileDTO }) {
  const mutate = useVoiceMutation();
  const [value, setValue] = useState(String(profile.maxReferenceSeconds));
  const dirty = Number(value) !== profile.maxReferenceSeconds;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-bg-soft p-3">
      <p className="text-sm">
        Usadas na geração: <strong>{profile.usedReferenceSeconds.toFixed(0)} s</strong> de{' '}
        {profile.maxReferenceSeconds} s
        <span className="text-xs text-muted"> · guardadas: {profile.totalReferenceSeconds} s</span>
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Tempo máximo da referência (segundos)" htmlFor="ref-budget">
          <Input
            id="ref-budget"
            type="number"
            min={5}
            max={300}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="w-32"
          />
        </Field>
        <Button
          size="sm"
          variant="secondary"
          disabled={!dirty}
          loading={mutate.isPending}
          onClick={() =>
            mutate.mutate({
              path: '/voice/model-settings',
              method: 'PUT',
              json: { modelId: profile.modelId, maxReferenceSeconds: Number(value) },
            })
          }
        >
          Salvar
        </Button>
      </div>
      {mutate.error && <p className="text-xs text-danger">{(mutate.error as Error).message}</p>}
      <p className="text-xs text-subtle">
        Vale para todas as vozes deste modelo. O padrão é 30 s: referências muito longas podem fazer
        o modelo “enrolar”. O provedor limita o tamanho (15 MiB, cerca de 5 minutos).
      </p>
    </div>
  );
}

/** Prova de voz: gera uma amostra curta e toca quando ficar pronta. */
function SampleModal({ profile, onClose }: { profile: VoiceProfileDTO; onClose: () => void }) {
  const start = useVoiceMutation<{ generation: VoiceGenerationDTO }>();
  const [id, setId] = useState<string | null>(null);
  const gen = useVoiceGeneration(id);
  const g = gen.data?.generation;
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Testar voz — ${profile.name}`}
      description="Gera uma frase curta com esta voz. Conta como uma geração no custo."
      footer={
        <Button variant="ghost" onClick={onClose}>
          Fechar
        </Button>
      }
    >
      <div className="space-y-3">
        {start.error && <Alert tone="danger">{(start.error as Error).message}</Alert>}
        {!id && (
          <Button
            loading={start.isPending}
            onClick={() =>
              start.mutate(
                { path: `/voice/profiles/${profile.id}/test` },
                { onSuccess: (r) => setId(r.generation.id) },
              )
            }
          >
            <FlaskConical className="h-4 w-4" aria-hidden /> Gerar amostra
          </Button>
        )}
        {g && (g.status === 'QUEUED' || g.status === 'PROCESSING') && (
          <p className="flex items-center gap-2 text-sm text-muted" role="status">
            <Spinner /> {g.status === 'QUEUED' ? 'Na fila…' : 'Gerando o áudio…'}
          </p>
        )}
        {g?.status === 'FAILED' && <Alert tone="danger">{g.error}</Alert>}
        {g?.status === 'DONE' && (
          // eslint-disable-next-line jsx-a11y/media-has-caption
          <audio src={generationFileUrl(g.id)} controls autoPlay className="w-full" />
        )}
      </div>
    </Modal>
  );
}

/** Teste de conexão com a OpenRouter (a chave fica em MultiZap AI → Configurações). */
function ConnectionTest() {
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    setState(null);
    try {
      const r = await api<{ ok: boolean; error?: string }>('/ai/settings/test', { method: 'POST' });
      setState({
        ok: r.ok,
        text: r.ok ? 'Conexão com a OpenRouter funcionando.' : (r.error ?? 'Falha.'),
      });
    } catch (err) {
      setState({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" loading={busy} onClick={() => void test()}>
        Testar conexão
      </Button>
      {state && (
        <span className={state.ok ? 'text-xs text-success' : 'text-xs text-danger'} role="status">
          {state.text}
        </span>
      )}
    </div>
  );
}

export function VoicesTab({ onGenerate }: { onGenerate: (profileId: string) => void }) {
  const models = useVoiceModels();
  const profiles = useVoiceProfiles();
  const mutate = useVoiceMutation();
  const [edit, setEdit] = useState<VoiceProfileDTO | 'new' | null>(null);
  const [refs, setRefs] = useState<string | null>(null);
  const [sample, setSample] = useState<VoiceProfileDTO | null>(null);
  const [del, setDel] = useState<VoiceProfileDTO | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (models.isLoading || profiles.isLoading)
    return (
      <div className="grid h-40 place-items-center">
        <Spinner />
      </div>
    );
  if (models.error) return <Alert tone="danger">{(models.error as Error).message}</Alert>;
  const items = profiles.data?.items ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">
          Vozes reutilizáveis em qualquer agente. Clone só a sua voz ou a de quem autorizou.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <ConnectionTest />
          <Button onClick={() => setEdit('new')} disabled={!models.data}>
            <Plus className="h-4 w-4" aria-hidden /> Adicionar voz
          </Button>
        </div>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      {items.length === 0 ? (
        <EmptyState
          icon={Mic}
          title="Nenhuma voz cadastrada"
          description="Crie uma voz pronta do modelo ou clone uma voz autorizada para começar."
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {items.map((p) => (
            <Card key={p.id} className="space-y-3 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-semibold">{p.name}</p>
                  <p className="truncate text-xs text-muted">{p.modelName ?? p.modelId}</p>
                </div>
                <Badge tone={STATUS_TONE[p.status]} title={p.statusReason ?? undefined}>
                  {STATUS_LABEL[p.status]}
                </Badge>
              </div>
              {p.description && <p className="line-clamp-2 text-xs text-muted">{p.description}</p>}
              <div className="flex flex-wrap gap-1.5 text-xs text-muted">
                <Badge tone="neutral">
                  {p.kind === 'CLONE' ? 'Clonada' : `Pronta: ${p.presetVoice ?? 'padrão'}`}
                </Badge>
                {p.kind === 'CLONE' && (
                  <Badge tone="neutral">
                    {p.references.length} gravação(ões) · {p.usedReferenceSeconds.toFixed(0)} s
                    usados
                  </Badge>
                )}
                {p.agentCount > 0 && <Badge tone="info">{p.agentCount} agente(s)</Badge>}
                <span>{p.generationCount} geração(ões)</span>
              </div>
              {p.statusReason && p.status !== 'READY' && (
                <p className="text-xs text-warning">{p.statusReason}</p>
              )}
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" disabled={p.status !== 'READY'} onClick={() => onGenerate(p.id)}>
                  <AudioLines className="h-4 w-4" aria-hidden /> Gerar áudio
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={p.status !== 'READY'}
                  onClick={() => setSample(p)}
                >
                  <FlaskConical className="h-4 w-4" aria-hidden /> Testar
                </Button>
                {p.kind === 'CLONE' && (
                  <Button size="sm" variant="secondary" onClick={() => setRefs(p.id)}>
                    <Mic className="h-4 w-4" aria-hidden /> Referências
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Editar voz"
                  onClick={() => setEdit(p)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Duplicar voz"
                  onClick={() =>
                    mutate.mutate(
                      { path: `/voice/profiles/${p.id}/duplicate` },
                      { onError: (e) => setError((e as Error).message) },
                    )
                  }
                >
                  <Copy className="h-4 w-4" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Excluir voz"
                  onClick={() => setDel(p)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {edit && models.data && (
        <ProfileModal
          profile={edit === 'new' ? null : edit}
          models={models.data}
          authorizationText={profiles.data?.authorizationText ?? ''}
          onClose={() => setEdit(null)}
          onSaved={(p) => {
            setEdit(null);
            if (p.kind === 'CLONE' && p.references.length === 0) setRefs(p.id);
          }}
        />
      )}
      {refs && <ReferencesModal id={refs} onClose={() => setRefs(null)} />}
      {sample && <SampleModal profile={sample} onClose={() => setSample(null)} />}
      {del && (
        <ConfirmNameModal
          open
          onOpenChange={(o) => !o && setDel(null)}
          title="Excluir voz"
          name={del.name}
          description={`Apaga definitivamente a voz e as ${del.references.length} gravação(ões) de referência. Os áudios já gerados ficam na biblioteca. Agentes que usam esta voz voltam a responder só em texto.`}
          loading={mutate.isPending}
          error={mutate.error ? (mutate.error as Error).message : null}
          onConfirm={() =>
            mutate.mutate(
              { path: `/voice/profiles/${del.id}`, method: 'DELETE' },
              { onSuccess: () => setDel(null) },
            )
          }
        />
      )}
    </div>
  );
}
