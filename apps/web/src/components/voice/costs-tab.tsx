'use client';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { Alert, Badge, Button, Card, Select, Spinner, StatCard } from '@multizap/ui';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { voiceKeys } from '@/lib/voice';

interface Agg {
  generations: number;
  failed: number;
  chars: number;
  costUsd: number;
  unconfirmed: number;
}
interface Costs {
  days: number;
  total: Agg;
  byModel: (Agg & { modelId: string; modelName: string })[];
  byVoice: (Agg & { profileId: string | null; name: string })[];
  byDay: (Agg & { date: string })[];
  failures: {
    id: string;
    name: string;
    modelId: string;
    error: string | null;
    createdAt: string;
  }[];
  requests: {
    id: string;
    name: string;
    voice: string | null;
    modelId: string;
    status: string;
    source: string;
    chars: number;
    costUsd: number | null;
    costConfirmed: boolean;
    providerGenerationId: string | null;
    createdAt: string;
  }[];
  note: string;
}

const usd = (v: number) => `US$ ${v.toFixed(4)}`;

/** Consumo do Laboratório de Vozes: só custos confirmados pela OpenRouter, sem estimativas. */
export function CostsTab() {
  const [days, setDays] = useState(30);
  const qc = useQueryClient();
  const costs = useQuery({
    queryKey: voiceKeys.costs(days),
    queryFn: () => api<Costs>(`/voice/costs?days=${days}`),
  });
  const [refreshing, setRefreshing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setRefreshing(true);
    setMsg(null);
    setError(null);
    try {
      const r = await api<{ checked: number; confirmed: number }>('/voice/costs/refresh', {
        method: 'POST',
      });
      setMsg(`${r.confirmed} de ${r.checked} custo(s) pendente(s) confirmado(s).`);
      await qc.invalidateQueries({ queryKey: ['voice', 'costs'] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  if (costs.isLoading)
    return (
      <div className="grid h-32 place-items-center">
        <Spinner />
      </div>
    );
  if (!costs.data) return <Alert tone="danger">{(costs.error as Error)?.message}</Alert>;
  const c = costs.data;
  const max = Math.max(1, ...c.byDay.map((d) => d.generations));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Período"
          className="w-40"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        >
          <option value={7}>Últimos 7 dias</option>
          <option value={30}>Últimos 30 dias</option>
          <option value={90}>Últimos 90 dias</option>
        </Select>
        <Button variant="secondary" size="sm" loading={refreshing} onClick={() => void refresh()}>
          <RefreshCw className="h-4 w-4" aria-hidden /> Confirmar custos pendentes
        </Button>
        {msg && <span className="text-xs text-success">{msg}</span>}
      </div>
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Gerações" value={String(c.total.generations)} />
        <StatCard label="Custo confirmado" value={usd(c.total.costUsd)} />
        <StatCard label="Com falha" value={String(c.total.failed)} />
        <StatCard label="Custo não informado" value={String(c.total.unconfirmed)} />
      </div>
      <p className="text-xs text-subtle">{c.note}</p>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="space-y-2 p-4">
          <p className="text-sm font-semibold">Por modelo</p>
          {c.byModel.length === 0 ? (
            <p className="text-sm text-muted">Sem gerações no período.</p>
          ) : (
            c.byModel.map((m) => (
              <div key={m.modelId} className="flex items-center justify-between gap-3 text-sm">
                <span className="truncate">{m.modelName}</span>
                <span className="shrink-0 text-xs text-muted">
                  {m.generations} ger. · {usd(m.costUsd)}
                </span>
              </div>
            ))
          )}
        </Card>
        <Card className="space-y-2 p-4">
          <p className="text-sm font-semibold">Por voz</p>
          {c.byVoice.length === 0 ? (
            <p className="text-sm text-muted">Sem gerações no período.</p>
          ) : (
            c.byVoice.map((v) => (
              <div
                key={v.profileId ?? 'x'}
                className="flex items-center justify-between gap-3 text-sm"
              >
                <span className="truncate">{v.name}</span>
                <span className="shrink-0 text-xs text-muted">
                  {v.generations} ger. · {usd(v.costUsd)}
                </span>
              </div>
            ))
          )}
        </Card>
      </div>

      <Card className="space-y-2 p-4">
        <p className="text-sm font-semibold">Por dia</p>
        {c.byDay.length === 0 ? (
          <p className="text-sm text-muted">Sem gerações no período.</p>
        ) : (
          c.byDay.map((d) => (
            <div key={d.date} className="flex items-center gap-3 text-xs">
              <span className="w-20 shrink-0 text-muted">
                {d.date.split('-').reverse().join('/')}
              </span>
              <div className="h-2 flex-1 rounded bg-surface-2">
                <div
                  className="h-2 rounded bg-accent"
                  style={{ width: `${(d.generations / max) * 100}%` }}
                />
              </div>
              <span className="w-28 shrink-0 text-right text-muted">
                {d.generations} · {usd(d.costUsd)}
              </span>
            </div>
          ))
        )}
      </Card>

      {c.failures.length > 0 && (
        <Card className="space-y-2 p-4">
          <p className="text-sm font-semibold">Falhas de geração</p>
          {c.failures.map((f) => (
            <p key={f.id} className="text-xs text-muted">
              <span className="text-fg">{f.name}</span> · {f.modelId} ·{' '}
              {formatDateTime(f.createdAt)} —{' '}
              <span className="text-danger">{f.error ?? 'erro'}</span>
            </p>
          ))}
        </Card>
      )}

      <Card className="overflow-x-auto p-4">
        <p className="mb-2 text-sm font-semibold">Histórico de requisições</p>
        <table className="w-full min-w-[640px] text-left text-xs">
          <thead className="text-muted">
            <tr>
              <th className="py-1 pr-2 font-medium">Quando</th>
              <th className="pr-2 font-medium">Áudio</th>
              <th className="pr-2 font-medium">Voz / modelo</th>
              <th className="pr-2 font-medium">Caracteres</th>
              <th className="pr-2 font-medium">Custo</th>
              <th className="font-medium">Geração (OpenRouter)</th>
            </tr>
          </thead>
          <tbody>
            {c.requests.map((r) => (
              <tr key={r.id} className="border-t border-border">
                <td className="py-1.5 pr-2">{formatDateTime(r.createdAt)}</td>
                <td className="pr-2">
                  {r.name} {r.status === 'FAILED' && <Badge tone="danger">erro</Badge>}
                </td>
                <td className="pr-2 text-muted">
                  {r.voice ?? '—'} · {r.modelId}
                </td>
                <td className="pr-2 tabular-nums">{r.chars}</td>
                <td className="pr-2 tabular-nums">
                  {r.costConfirmed && r.costUsd !== null
                    ? usd(r.costUsd)
                    : r.status === 'DONE'
                      ? 'não informado'
                      : '—'}
                </td>
                <td className="truncate text-subtle">{r.providerGenerationId ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
