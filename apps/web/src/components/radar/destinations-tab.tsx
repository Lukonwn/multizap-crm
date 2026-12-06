'use client';
import { useState } from 'react';
import { Pause, Play, Plus, RefreshCw } from 'lucide-react';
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
import { useAccounts } from '@/lib/accounts';
import {
  useRadarDestinations,
  useRadarGroups,
  useRadarMutation,
  useRadarNiches,
  type RadarDestinationDTO,
} from '@/lib/radar';
import { KindLabel, NicheDot, errMsg } from './common';

function AddDestination({ onClose }: { onClose: () => void }) {
  const niches = useRadarNiches();
  const accounts = useAccounts();
  const m = useRadarMutation();
  const [f, setF] = useState({
    nicheId: '',
    kind: 'GROUP',
    accountId: '',
    name: '',
    jid: '',
    invite: '',
  });
  const groups = useRadarGroups(f.kind === 'GROUP' ? f.accountId : '');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.value });
  const sync = useRadarMutation();
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Novo destino"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={!f.nicheId || !f.accountId || f.name.trim().length < 2}
            onClick={() =>
              m.mutate(
                {
                  path: '/radar/destinations',
                  json: {
                    nicheId: f.nicheId,
                    kind: f.kind,
                    accountId: f.accountId,
                    name: f.name,
                    ...(f.kind === 'GROUP' ? { jid: f.jid } : { invite: f.invite }),
                  },
                },
                { onSuccess: onClose },
              )
            }
          >
            Adicionar
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Nicho" htmlFor="dn-n">
          <Select id="dn-n" value={f.nicheId} onChange={set('nicheId')}>
            <option value="">Escolha…</option>
            {niches.data?.items.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Tipo" htmlFor="dn-k">
            <Select id="dn-k" value={f.kind} onChange={set('kind')}>
              <option value="GROUP">Grupo</option>
              <option value="CHANNEL">Canal</option>
            </Select>
          </Field>
          <Field label="Instância WhatsApp" htmlFor="dn-a">
            <Select id="dn-a" value={f.accountId} onChange={set('accountId')}>
              <option value="">Escolha…</option>
              {accounts.data?.items.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="Nome de exibição" htmlFor="dn-name">
          <Input id="dn-name" value={f.name} onChange={set('name')} />
        </Field>
        {f.kind === 'GROUP' ? (
          <>
            <Field label="Grupo" htmlFor="dn-g">
              <div className="flex gap-2">
                <Select
                  id="dn-g"
                  value={f.jid}
                  onChange={(e) => {
                    const g = groups.data?.items.find((x) => x.jid === e.target.value);
                    setF({ ...f, jid: e.target.value, name: f.name || g?.name || '' });
                  }}
                >
                  <option value="">Escolha na lista…</option>
                  {groups.data?.items
                    .filter((g) => !g.used)
                    .map((g) => (
                      <option key={g.jid} value={g.jid}>
                        {g.name}
                      </option>
                    ))}
                </Select>
                <Button
                  variant="secondary"
                  disabled={!f.accountId}
                  loading={sync.isPending}
                  onClick={() =>
                    sync.mutate({ path: '/radar/groups/sync', json: { accountId: f.accountId } })
                  }
                  aria-label="Atualizar lista de grupos"
                >
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </div>
            </Field>
            <p className="text-xs text-subtle">
              A lista vem da própria instância (leitura dos grupos dos quais ela participa). Clique
              em atualizar e aguarde alguns segundos. Você também pode colar o endereço do grupo
              (…@g.us).
            </p>
            <Input
              aria-label="Endereço do grupo"
              placeholder="…@g.us"
              value={f.jid}
              onChange={set('jid')}
            />
          </>
        ) : (
          <Field
            label="Link ou código do canal"
            htmlFor="dn-i"
            hint="Ex.: https://whatsapp.com/channel/…"
          >
            <Input id="dn-i" value={f.invite} onChange={set('invite')} />
          </Field>
        )}
        {(m.error || sync.error) && <Alert tone="danger">{errMsg(m.error ?? sync.error)}</Alert>}
      </div>
    </Modal>
  );
}

function Row({ d }: { d: RadarDestinationDTO }) {
  const m = useRadarMutation();
  const patch = (json: object) =>
    m.mutate({ path: `/radar/destinations/${d.id}`, method: 'PATCH', json });
  return (
    <Card className="space-y-2 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium text-fg">
            {KindLabel[d.kind]} · {d.name}
          </p>
          <p className="text-xs text-subtle">
            <NicheDot color={d.nicheColor} name={d.nicheName} /> · {d.accountName}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {!d.accountConnected && <Badge tone="danger">Instância desconectada</Badge>}
          {d.kind === 'CHANNEL' && !d.resolved && (
            <Badge tone="warning">Canal não identificado</Badge>
          )}
          <Badge tone={d.verified ? 'success' : 'neutral'}>
            {d.verified ? 'Verificado' : 'Não verificado'}
          </Badge>
          <Badge tone={!d.enabled ? 'neutral' : d.paused ? 'warning' : 'success'} dot>
            {!d.enabled ? 'Desativado' : d.paused ? 'Pausado' : 'Ativo'}
          </Badge>
        </div>
      </div>
      {!d.verified && (
        <p className="text-xs text-subtle">
          Só passa a “verificado” depois da primeira publicação confirmada pelo WhatsApp.
        </p>
      )}
      {d.lastError && <p className="text-xs text-danger">{d.lastError}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" onClick={() => patch({ paused: !d.paused })}>
          {d.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          {d.paused ? 'Retomar' : 'Pausar'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => patch({ enabled: !d.enabled })}>
          {d.enabled ? 'Desativar' : 'Ativar'}
        </Button>
        {d.kind === 'CHANNEL' && !d.resolved && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => m.mutate({ path: `/radar/destinations/${d.id}/resolve` })}
          >
            Identificar canal
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (confirm(`Remover o destino "${d.name}"?`))
              m.mutate({ path: `/radar/destinations/${d.id}`, method: 'DELETE' });
          }}
        >
          Remover
        </Button>
      </div>
      {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
    </Card>
  );
}

export function RadarDestinationsTab() {
  const q = useRadarDestinations();
  const [adding, setAdding] = useState(false);
  if (!q.data) return <Spinner />;
  return (
    <div className="space-y-4">
      <Alert tone="info">
        A publicação em canais depende do suporte do WhatsApp à conta e ainda não foi verificada
        neste ambiente. Se um envio não for possível, a mensagem fica preparada na fila e você pode
        publicar manualmente — nada é marcado como enviado sem confirmação.
      </Alert>
      <div className="flex justify-end">
        <Button onClick={() => setAdding(true)}>
          <Plus className="h-4 w-4" /> Novo destino
        </Button>
      </div>
      {!q.data.items.length ? (
        <EmptyState
          title="Nenhum destino"
          description="Adicione grupos ou canais de uma instância já conectada."
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {q.data.items.map((d) => (
            <Row key={d.id} d={d} />
          ))}
        </div>
      )}
      {adding && <AddDestination onClose={() => setAdding(false)} />}
    </div>
  );
}
