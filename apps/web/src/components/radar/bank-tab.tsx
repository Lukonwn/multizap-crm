'use client';
import { useState } from 'react';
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
import {
  brl,
  useRadarBank,
  useRadarMutation,
  useRadarNiches,
  type RadarBankItem,
} from '@/lib/radar';
import { NicheDot, OfferBadge, errMsg } from './common';

const toCents = (v: string) => {
  const n = Number(v.trim().replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};
const toStr = (c: number | null) => (c === null ? '' : (c / 100).toFixed(2).replace('.', ','));

interface Row {
  confirmed: boolean;
  price: string;
  previous: string;
  link: string;
}

function Republish({ items, onClose }: { items: RadarBankItem[]; onClose: () => void }) {
  const m = useRadarMutation<{
    results: { productId: string; ok: boolean; status?: string; reason?: string; error?: string }[];
  }>();
  const [approve, setApprove] = useState(true);
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(
      items.map((i) => [
        i.id,
        {
          confirmed: false,
          price: toStr(i.priceCents),
          previous: toStr(i.previousPriceCents),
          link: '',
        },
      ]),
    ),
  );
  const patch = (id: string, p: Partial<Row>) =>
    setRows((r) => ({ ...r, [id]: { ...r[id]!, ...p } }));
  const ready = items.filter((i) => rows[i.id]!.confirmed && toCents(rows[i.id]!.price));
  const done = m.data?.results;
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Republicar produtos"
      className="max-w-3xl"
      footer={
        done ? (
          <Button onClick={onClose}>Fechar</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button
              loading={m.isPending}
              disabled={!ready.length}
              onClick={() =>
                m.mutate({
                  path: '/radar/bank/republish',
                  json: {
                    approve,
                    items: ready.map((i) => {
                      const r = rows[i.id]!;
                      return {
                        productId: i.id,
                        priceCents: toCents(r.price),
                        previousPriceCents: toCents(r.previous),
                        affiliateUrl: r.link.trim() || null,
                      };
                    }),
                  },
                })
              }
            >
              Republicar {ready.length || ''}
            </Button>
          </>
        )
      }
    >
      <div className="max-h-[72vh] space-y-3 overflow-y-auto pr-1 text-sm">
        {done ? (
          <>
            <Alert tone={done.every((r) => r.ok) ? 'success' : 'warning'}>
              {done.filter((r) => r.ok).length} de {done.length} processadas. Os aprovados já
              aparecem em Ofertas, prontos para o <strong>Programar tudo</strong>.
            </Alert>
            <ul className="space-y-1 text-xs">
              {done.map((r) => {
                const it = items.find((i) => i.id === r.productId);
                return (
                  <li key={r.productId} className={r.ok ? 'text-fg' : 'text-danger'}>
                    {it?.title}: {r.ok ? `${r.status}${r.reason ? ` — ${r.reason}` : ''}` : r.error}
                  </li>
                );
              })}
            </ul>
          </>
        ) : (
          <>
            <Alert tone="info">
              O preço muda com o tempo. Confira cada produto no Mercado Livre e marque{' '}
              <strong>“Preço conferido hoje”</strong>; só os marcados são republicados. Os seus
              links de afiliado continuam valendo, e você só informa um novo se quiser trocar.
            </Alert>
            {items.map((i) => {
              const r = rows[i.id]!;
              return (
                <div key={i.id} className="space-y-2 rounded-lg border border-border p-3">
                  <p className="font-medium text-fg">{i.title}</p>
                  <p className="text-xs text-subtle">
                    Conferido por último em {formatDateTime(i.priceCheckedAt)} ({brl(i.priceCents)}
                    {i.previousPriceCents ? `, antes ${brl(i.previousPriceCents)}` : ''})
                  </p>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <Input
                      aria-label="Preço atual"
                      placeholder="Preço atual"
                      inputMode="decimal"
                      value={r.price}
                      onChange={(e) => patch(i.id, { price: e.target.value, confirmed: false })}
                    />
                    <Input
                      aria-label="Preço anterior"
                      placeholder="Preço anterior"
                      inputMode="decimal"
                      value={r.previous}
                      onChange={(e) => patch(i.id, { previous: e.target.value, confirmed: false })}
                    />
                    <Input
                      aria-label="Novo link de afiliado (opcional)"
                      placeholder="Novo link (opcional)"
                      value={r.link}
                      onChange={(e) => patch(i.id, { link: e.target.value })}
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={r.confirmed}
                      onChange={(e) => patch(i.id, { confirmed: e.target.checked })}
                    />
                    Preço conferido hoje
                  </label>
                </div>
              );
            })}
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={approve}
                onChange={(e) => setApprove(e.target.checked)}
              />
              Aprovar automaticamente as que passarem nas regras do nicho
            </label>
            {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
          </>
        )}
      </div>
    </Modal>
  );
}

export function RadarBankTab() {
  const niches = useRadarNiches();
  const [f, setF] = useState({ nicheId: '', q: '', sort: 'recent' });
  const [page, setPage] = useState(1);
  const [sel, setSel] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const q = useRadarBank({ ...f, page });
  const set =
    (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      setF({ ...f, [k]: e.target.value });
      setPage(1);
    };
  const toggle = (id: string) =>
    setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const chosen = q.data?.items.filter((i) => sel.includes(i.id)) ?? [];
  return (
    <div className="space-y-4">
      <Card className="flex flex-wrap items-end gap-3 p-4">
        <div className="w-40">
          <Select aria-label="Nicho" value={f.nicheId} onChange={set('nicheId')}>
            <option value="">Todos os nichos</option>
            {niches.data?.items.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="w-48">
          <Select aria-label="Ordem" value={f.sort} onChange={set('sort')}>
            <option value="recent">Publicados há pouco</option>
            <option value="oldest">Publicados há mais tempo</option>
            <option value="most">Mais publicados</option>
            <option value="never">Nunca publicados</option>
          </Select>
        </div>
        <div className="w-48">
          <Input aria-label="Buscar" placeholder="Buscar produto" value={f.q} onChange={set('q')} />
        </div>
        <Button className="ml-auto" disabled={!chosen.length} onClick={() => setOpen(true)}>
          Republicar {chosen.length || ''}
        </Button>
      </Card>
      {!q.data ? (
        <Spinner />
      ) : !q.data.items.length ? (
        <EmptyState
          title="Banco vazio"
          description="Os produtos que você cadastra ou importa ficam guardados aqui, com o histórico de publicações."
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {q.data.items.map((i) => (
            <Card key={i.id} className="space-y-2 p-4">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={sel.includes(i.id)}
                  onChange={() => toggle(i.id)}
                />
                {i.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={i.imageUrl}
                    alt=""
                    className="h-14 w-14 shrink-0 rounded-lg object-cover"
                  />
                ) : (
                  <div className="h-14 w-14 shrink-0 rounded-lg bg-surface-3" />
                )}
                <div className="min-w-0">
                  <p className="line-clamp-2 text-sm font-medium text-fg">{i.title}</p>
                  <NicheDot color={i.nicheColor} name={i.nicheName} />
                </div>
              </label>
              <p className="text-xs text-muted">
                Último preço conferido: <strong className="text-fg">{brl(i.priceCents)}</strong> em{' '}
                {formatDateTime(i.priceCheckedAt)}
              </p>
              <p className="text-xs text-subtle">
                {i.publishedCount
                  ? `Publicado ${i.publishedCount}x · última vez ${formatDateTime(i.lastPublishedAt)}${i.lastDestinations.length ? ` em ${i.lastDestinations.join(', ')}` : ''}`
                  : 'Nunca publicado'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {i.currentOffer && <OfferBadge s={i.currentOffer.status} />}
                {!i.affiliateUrl && <Badge tone="warning">Sem link de afiliado</Badge>}
              </div>
            </Card>
          ))}
        </div>
      )}
      {q.data && q.data.total > q.data.pageSize && (
        <div className="flex items-center justify-center gap-3 text-sm text-muted">
          <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Anterior
          </Button>
          Página {page} de {Math.ceil(q.data.total / q.data.pageSize)}
          <Button
            size="sm"
            variant="ghost"
            disabled={page * q.data.pageSize >= q.data.total}
            onClick={() => setPage(page + 1)}
          >
            Próxima
          </Button>
        </div>
      )}
      {open && (
        <Republish
          items={chosen}
          onClose={() => {
            setOpen(false);
            setSel([]);
          }}
        />
      )}
    </div>
  );
}
