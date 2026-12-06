'use client';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Hash,
  Package,
  Radio,
  Send,
  XCircle,
} from 'lucide-react';
import { Alert, Badge, Button, Card, EmptyState, Spinner, StatCard } from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import { useRadarDashboard, useRadarMutation, useRadarSources } from '@/lib/radar';
import { KindLabel, NicheDot, PostBadge, errMsg } from './common';

function Meter({ label, used, max }: { label: string; used: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs text-muted">
        <span>{label}</span>
        <span className="tabular-nums text-fg">
          {used} / {max}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-3">
        <div
          className="h-full rounded-full bg-accent transition-all"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function RadarDashboardTab({ onGo }: { onGo: (t: 'ofertas' | 'destinos') => void }) {
  const q = useRadarDashboard();
  const src = useRadarSources();
  const toggle = useRadarMutation();
  const d = q.data;
  if (!d) return <Spinner />;
  const max = Math.max(1, ...d.series.map((s) => s.count));
  const ml = src.data?.items.find((s) => s.id === 'mercadolivre');
  return (
    <div className="space-y-5">
      {d.paused && (
        <Alert tone="warning">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>Radar pausado: nenhuma publicação será enviada.</span>
            <Button
              size="sm"
              loading={toggle.isPending}
              onClick={() =>
                toggle.mutate({ path: '/radar/settings', method: 'PATCH', json: { paused: false } })
              }
            >
              Retomar
            </Button>
          </div>
        </Alert>
      )}
      {ml && !ml.ready && (
        <Alert tone="info">
          <strong>Mercado Livre:</strong> {ml.reason} Enquanto isso, cadastre os produtos em{' '}
          <button className="underline" onClick={() => onGo('ofertas')}>
            Ofertas
          </button>
          .
        </Alert>
      )}
      {toggle.error && <Alert tone="danger">{errMsg(toggle.error)}</Alert>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Produtos encontrados" value={d.totals.products} icon={Package} />
        <StatCard
          label="Ofertas aprovadas"
          value={d.totals.approved}
          icon={CheckCircle2}
          tone="success"
          hint={`${d.totals.pendingReview} aguardando aprovação`}
        />
        <StatCard
          label="Descartadas"
          value={d.totals.discarded}
          icon={XCircle}
          tone="neutral"
          hint={`${d.totals.needsLink} aguardando link`}
        />
        <StatCard label="Publicadas" value={d.totals.published} icon={Send} tone="success" />
        <StatCard label="Pendentes na fila" value={d.totals.pending} icon={Clock} tone="warning" />
        <StatCard label="Falhas" value={d.totals.failed} icon={AlertTriangle} tone="danger" />
        <StatCard label="Grupos ativos" value={d.totals.groupsActive} icon={Hash} />
        <StatCard label="Canais ativos" value={d.totals.channelsActive} icon={Radio} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="radar-glow space-y-4 p-5">
          <h3 className="text-sm font-medium text-fg">Limites de publicação</h3>
          <Meter label="Hoje" used={d.limits.dailyUsed} max={d.limits.dailyMax} />
          <Meter label="Última hora" used={d.limits.lastHour} max={d.limits.hourMax} />
          <p className="text-xs text-subtle">
            Intervalo mínimo entre publicações: {d.limits.minIntervalMinutes} min.
          </p>
        </Card>
        <Card className="p-5 lg:col-span-2">
          <h3 className="mb-3 text-sm font-medium text-fg">Publicações — últimos 14 dias</h3>
          {d.series.every((s) => s.count === 0) ? (
            <p className="py-6 text-center text-sm text-subtle">Nenhuma publicação no período.</p>
          ) : (
            <div
              className="flex h-32 items-end gap-1.5"
              role="img"
              aria-label="Publicações por dia"
            >
              {d.series.map((s) => (
                <div
                  key={s.day}
                  className="flex flex-1 flex-col items-center gap-1"
                  title={`${s.day}: ${s.count}`}
                >
                  <div
                    className="w-full rounded-t bg-accent/80"
                    style={{ height: `${(s.count / max) * 100}%`, minHeight: s.count ? 4 : 1 }}
                  />
                  <span className="text-[10px] text-subtle">{s.day.slice(8)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="p-5 lg:col-span-2">
          <h3 className="mb-3 text-sm font-medium text-fg">Próximas publicações</h3>
          {!d.upcoming.length ? (
            <EmptyState
              title="Fila vazia"
              description="Aprove ofertas e escolha os destinos para enfileirar."
            />
          ) : (
            <ul className="divide-y divide-border">
              {d.upcoming.map((u) => (
                <li
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate text-fg">{u.product}</p>
                    <p className="text-xs text-subtle">
                      <NicheDot color={u.nicheColor} name={u.niche} /> ·{' '}
                      {KindLabel[u.destinationKind]} {u.destination}
                    </p>
                    {u.waitingReason && <p className="text-xs text-warning">{u.waitingReason}</p>}
                  </div>
                  <div className="text-right text-xs text-muted">
                    <PostBadge s={u.status} />
                    <p className="mt-1">{formatDateTime(u.scheduledFor)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className="space-y-3 p-5">
          <h3 className="text-sm font-medium text-fg">Por nicho</h3>
          {d.perNiche.length === 0 && <p className="text-sm text-subtle">Nenhum nicho criado.</p>}
          {d.perNiche.map((n) => (
            <div key={n.id} className="flex items-center justify-between text-sm">
              <NicheDot color={n.color} name={n.name} />
              <Badge tone="neutral">{n.published} publicadas</Badge>
            </div>
          ))}
          <div className="border-t border-border pt-3 text-xs text-subtle">
            <p className="font-medium text-muted">Cliques, vendas e comissões</p>
            <p>{d.results.available ? '' : 'Indisponível: ' + d.results.note}</p>
          </div>
        </Card>
      </div>
    </div>
  );
}
