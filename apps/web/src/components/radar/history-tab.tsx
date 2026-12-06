'use client';
import { useState } from 'react';
import { Card, EmptyState, Select, Spinner } from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import { useRadarHistory, useRadarNiches, useRadarPosts } from '@/lib/radar';
import { KindLabel, NicheDot, PostBadge } from './common';

export function RadarHistoryTab() {
  const niches = useRadarNiches();
  const [nicheId, setNicheId] = useState('');
  const events = useRadarHistory({ nicheId });
  const posts = useRadarPosts();
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card className="p-5">
        <h3 className="mb-3 text-sm font-medium text-fg">Fila e publicações recentes</h3>
        {!posts.data ? (
          <Spinner />
        ) : !posts.data.items.length ? (
          <EmptyState title="Nada publicado ainda" />
        ) : (
          <ul className="divide-y divide-border">
            {posts.data.items.map((p) => (
              <li key={p.id} className="space-y-1 py-2.5 text-sm">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 truncate text-fg">{p.product}</p>
                  <PostBadge s={p.status} />
                </div>
                <p className="text-xs text-subtle">
                  <NicheDot color={p.nicheColor} name={p.niche} /> · {KindLabel[p.kind]}{' '}
                  {p.destination}
                </p>
                <p className="text-xs text-subtle">
                  Previsto {formatDateTime(p.scheduledFor)}
                  {p.sentAt && ` · enviado ${formatDateTime(p.sentAt)}`} · tentativas {p.attempts}
                </p>
                {p.error && <p className="text-xs text-danger">{p.error}</p>}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 border-t border-border pt-3 text-xs text-subtle">
          Cliques, vendas e comissões: indisponíveis — nenhuma fonte oficial conectada.
        </p>
      </Card>
      <Card className="p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium text-fg">Registro de eventos</h3>
          <div className="w-44">
            <Select aria-label="Nicho" value={nicheId} onChange={(e) => setNicheId(e.target.value)}>
              <option value="">Todos os nichos</option>
              {niches.data?.items.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </Select>
          </div>
        </div>
        {!events.data ? (
          <Spinner />
        ) : !events.data.items.length ? (
          <EmptyState title="Sem eventos" />
        ) : (
          <ul className="max-h-[70vh] space-y-2 overflow-y-auto pr-1">
            {events.data.items.map((e) => (
              <li key={e.id} className="text-xs">
                <span className="text-subtle">{formatDateTime(e.createdAt)}</span>{' '}
                <span className="text-fg">{e.message}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
