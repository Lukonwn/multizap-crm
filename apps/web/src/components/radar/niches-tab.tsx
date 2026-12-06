'use client';
import { useState } from 'react';
import { Pause, Play, Plus } from 'lucide-react';
import { Alert, Badge, Button, Card, EmptyState, Field, Input, Modal, Spinner } from '@multizap/ui';
import { useRadarMutation, useRadarNiches, type RadarNicheDTO } from '@/lib/radar';
import { Textarea } from '@/components/ai/textarea';
import { errMsg } from './common';

const list = (v: string) =>
  v
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
const num = (v: string) => (v.trim() === '' ? null : Number(v));

function NicheForm({ niche, onClose }: { niche?: RadarNicheDTO; onClose: () => void }) {
  const m = useRadarMutation();
  const [f, setF] = useState({
    name: niche?.name ?? '',
    color: niche?.color ?? '#22d3ee',
    keywords: niche?.keywords.join(', ') ?? '',
    excludeKeywords: niche?.excludeKeywords.join(', ') ?? '',
    categories: niche?.categories.join(', ') ?? '',
    minDiscountPct: String(niche?.minDiscountPct ?? 20),
    minPrice: niche?.minPriceCents ? String(niche.minPriceCents / 100) : '',
    maxPrice: niche?.maxPriceCents ? String(niche.maxPriceCents / 100) : '',
    autoApprove: niche?.autoApprove ?? false,
    requireKeywordMatch: niche?.requireKeywordMatch ?? true,
    messageTemplate: niche?.messageTemplate ?? '',
  });
  const t = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setF({ ...f, [k]: e.target.value });
  const body = () => ({
    name: f.name,
    color: f.color,
    keywords: list(f.keywords),
    excludeKeywords: list(f.excludeKeywords),
    categories: list(f.categories),
    minDiscountPct: Number(f.minDiscountPct) || 0,
    minPriceCents: f.minPrice ? Math.round(Number(f.minPrice.replace(',', '.')) * 100) : null,
    maxPriceCents: f.maxPrice ? Math.round(Number(f.maxPrice.replace(',', '.')) * 100) : null,
    autoApprove: f.autoApprove,
    requireKeywordMatch: f.requireKeywordMatch,
    messageTemplate: f.messageTemplate.trim() || null,
  });
  void num;
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={niche ? 'Editar nicho' : 'Novo nicho'}
      className="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={f.name.trim().length < 2}
            onClick={() =>
              m.mutate(
                niche
                  ? { path: `/radar/niches/${niche.id}`, method: 'PATCH', json: body() }
                  : { path: '/radar/niches', json: body() },
                { onSuccess: onClose },
              )
            }
          >
            Salvar
          </Button>
        </>
      }
    >
      <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1">
        <div className="grid grid-cols-[1fr_auto] items-end gap-3">
          <Field label="Nome" htmlFor="nf-n">
            <Input id="nf-n" value={f.name} onChange={t('name')} />
          </Field>
          <Field label="Cor" htmlFor="nf-c">
            <input
              id="nf-c"
              type="color"
              value={f.color}
              onChange={t('color')}
              className="h-10 w-14 rounded-lg border border-border bg-transparent"
            />
          </Field>
        </div>
        <Field label="Palavras-chave (separe por vírgula)" htmlFor="nf-k">
          <Input id="nf-k" value={f.keywords} onChange={t('keywords')} />
        </Field>
        <Field label="Palavras a excluir" htmlFor="nf-e">
          <Input id="nf-e" value={f.excludeKeywords} onChange={t('excludeKeywords')} />
        </Field>
        <Field label="Categorias" htmlFor="nf-cat">
          <Input id="nf-cat" value={f.categories} onChange={t('categories')} />
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Desconto mín. %" htmlFor="nf-d">
            <Input
              id="nf-d"
              inputMode="numeric"
              value={f.minDiscountPct}
              onChange={t('minDiscountPct')}
            />
          </Field>
          <Field label="Preço mín. R$" htmlFor="nf-p1">
            <Input id="nf-p1" inputMode="decimal" value={f.minPrice} onChange={t('minPrice')} />
          </Field>
          <Field label="Preço máx. R$" htmlFor="nf-p2">
            <Input id="nf-p2" inputMode="decimal" value={f.maxPrice} onChange={t('maxPrice')} />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={f.requireKeywordMatch}
            onChange={(e) => setF({ ...f, requireKeywordMatch: e.target.checked })}
          />
          Exigir uma palavra-chave no título
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={f.autoApprove}
            onChange={(e) => setF({ ...f, autoApprove: e.target.checked })}
          />
          Aprovar automaticamente ofertas válidas
        </label>
        <Field
          label="Modelo de mensagem do nicho (vazio = modelo global)"
          htmlFor="nf-t"
          hint="Variáveis: {{produto}} {{preco_anterior}} {{preco_atual}} {{desconto}} {{link}}"
        >
          <Textarea id="nf-t" rows={7} value={f.messageTemplate} onChange={t('messageTemplate')} />
        </Field>
        {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
      </div>
    </Modal>
  );
}

export function RadarNichesTab() {
  const q = useRadarNiches();
  const m = useRadarMutation();
  const [edit, setEdit] = useState<RadarNicheDTO | 'new' | null>(null);
  if (!q.data) return <Spinner />;
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button onClick={() => setEdit('new')}>
          <Plus className="h-4 w-4" /> Novo nicho
        </Button>
      </div>
      {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
      {!q.data.items.length ? (
        <EmptyState
          title="Nenhum nicho"
          description="Crie um nicho (ex.: Radar Perfumes) para começar. Cada um tem suas regras, destinos e modelo de mensagem."
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {q.data.items.map((n) => (
            <Card
              key={n.id}
              className="space-y-3 p-4"
              style={{ borderTop: `2px solid ${n.color}` }}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-medium text-fg">{n.name}</p>
                  <p className="text-xs text-subtle">
                    ≥ {n.minDiscountPct}% OFF · {n.keywords.length} palavra(s)-chave
                  </p>
                </div>
                <Badge tone={n.paused ? 'warning' : n.enabled ? 'success' : 'neutral'} dot>
                  {n.paused ? 'Pausado' : n.enabled ? 'Ativo' : 'Desativado'}
                </Badge>
              </div>
              <p className="text-xs text-muted">
                Ofertas: {Object.values(n.offers).reduce((a, b) => a + b, 0)} · Grupos{' '}
                {n.destinations.GROUP ?? 0} · Canais {n.destinations.CHANNEL ?? 0}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => setEdit(n)}>
                  Editar
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    m.mutate({ path: `/radar/niches/${n.id}/pause`, json: { paused: !n.paused } })
                  }
                >
                  {n.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                  {n.paused ? 'Retomar' : 'Pausar'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (confirm(`Excluir o nicho "${n.name}"?`))
                      m.mutate({ path: `/radar/niches/${n.id}`, method: 'DELETE' });
                  }}
                >
                  Excluir
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {edit && (
        <NicheForm niche={edit === 'new' ? undefined : edit} onClose={() => setEdit(null)} />
      )}
    </div>
  );
}
