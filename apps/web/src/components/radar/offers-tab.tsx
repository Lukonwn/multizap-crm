'use client';
import { useState } from 'react';
import { ExternalLink, Plus } from 'lucide-react';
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
import { formatDateTime } from '@/lib/format';
import {
  brl,
  useRadarDestinations,
  useRadarMutation,
  useRadarNiches,
  useRadarOffers,
  type RadarOfferDTO,
} from '@/lib/radar';
import { Textarea } from '@/components/ai/textarea';
import { ImportBatch } from './import-modal';
import { ScheduleAll } from './schedule-modal';
import { OFFER_LABEL, KindLabel, NicheDot, OfferBadge, PostBadge, errMsg } from './common';

const toCents = (v: string) => {
  const n = Number(v.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};

function AddProduct({ onClose }: { onClose: () => void }) {
  const niches = useRadarNiches();
  const m = useRadarMutation();
  const [f, setF] = useState({
    nicheId: '',
    title: '',
    url: '',
    imageUrl: '',
    price: '',
    previous: '',
    category: '',
    affiliateUrl: '',
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.value });
  const price = toCents(f.price);
  const ok = f.nicheId && f.title.trim().length >= 3 && f.url && price;
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Cadastrar produto"
      className="max-w-lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            loading={m.isPending}
            disabled={!ok}
            onClick={async () => {
              try {
                const r = await m.mutateAsync({
                  path: '/radar/products',
                  json: {
                    nicheId: f.nicheId,
                    title: f.title,
                    url: f.url,
                    imageUrl: f.imageUrl || null,
                    priceCents: price,
                    previousPriceCents: toCents(f.previous),
                    category: f.category || null,
                  },
                });
                const id = (r as { offer: RadarOfferDTO }).offer.product.id;
                if (f.affiliateUrl.trim())
                  await m.mutateAsync({
                    path: `/radar/products/${id}/links`,
                    json: { url: f.affiliateUrl },
                  });
                onClose();
              } catch {
                /* erro exibido abaixo */
              }
            }}
          >
            Cadastrar
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-subtle">
          Informe só dados reais, conferidos no anúncio. Sem o preço anterior real, o desconto não é
          calculado e a oferta não pode ser publicada.
        </p>
        <Field label="Nicho" htmlFor="rp-n">
          <Select id="rp-n" value={f.nicheId} onChange={set('nicheId')}>
            <option value="">Escolha…</option>
            {niches.data?.items.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Nome do produto" htmlFor="rp-t">
          <Input id="rp-t" value={f.title} onChange={set('title')} />
        </Field>
        <Field label="Link do produto" htmlFor="rp-u">
          <Input id="rp-u" value={f.url} onChange={set('url')} placeholder="https://" />
        </Field>
        <Field label="Link da imagem (opcional)" htmlFor="rp-i">
          <Input id="rp-i" value={f.imageUrl} onChange={set('imageUrl')} placeholder="https://" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preço atual (R$)" htmlFor="rp-p">
            <Input id="rp-p" inputMode="decimal" value={f.price} onChange={set('price')} />
          </Field>
          <Field label="Preço anterior (R$)" htmlFor="rp-a">
            <Input id="rp-a" inputMode="decimal" value={f.previous} onChange={set('previous')} />
          </Field>
        </div>
        <Field label="Categoria" htmlFor="rp-c">
          <Input id="rp-c" value={f.category} onChange={set('category')} />
        </Field>
        <Field
          label="Seu link de afiliado (opcional)"
          htmlFor="rp-l"
          hint="Gerado por você no programa oficial. Nunca usamos o link comum no lugar dele."
        >
          <Input
            id="rp-l"
            value={f.affiliateUrl}
            onChange={set('affiliateUrl')}
            placeholder="https://"
          />
        </Field>
        {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
      </div>
    </Modal>
  );
}

function OfferDetail({ offer, onClose }: { offer: RadarOfferDTO; onClose: () => void }) {
  const dests = useRadarDestinations();
  const m = useRadarMutation();
  const [link, setLink] = useState('');
  const [msg, setMsg] = useState(offer.messageOverride ?? '');
  const [sel, setSel] = useState<string[]>([]);
  const [when, setWhen] = useState('');
  const options = (dests.data?.items ?? []).filter((d) => d.nicheId === offer.nicheId);
  const run = (path: string, json?: unknown, method = 'POST') => m.mutate({ path, method, json });
  const toggle = (id: string) =>
    setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const canQueue = offer.status === 'APPROVED';
  return (
    <Modal open onOpenChange={(v) => !v && onClose()} title="Oferta" className="max-w-2xl">
      <div className="max-h-[75vh] space-y-4 overflow-y-auto pr-1 text-sm">
        <div className="flex gap-3">
          {offer.product.imageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={offer.product.imageUrl}
              alt=""
              className="h-20 w-20 rounded-lg object-cover"
            />
          )}
          <div className="min-w-0">
            <p className="font-medium text-fg">{offer.product.title}</p>
            <p className="text-xs text-subtle">
              {offer.product.category ?? 'Sem categoria'} · fonte {offer.product.source} · dados de{' '}
              {formatDateTime(offer.product.fetchedAt)}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <OfferBadge s={offer.status} />
              {offer.discountPct !== null && <Badge tone="success">{offer.discountPct}% OFF</Badge>}
            </div>
          </div>
        </div>
        <p className="text-muted">
          De {brl(offer.previousPriceCents)} por{' '}
          <strong className="text-fg">{brl(offer.priceCents)}</strong>
        </p>
        {offer.reasons.length > 0 && (
          <Alert tone="warning">
            <ul className="list-disc pl-4">
              {offer.reasons.map((r) => (
                <li key={r.code}>{r.message}</li>
              ))}
            </ul>
          </Alert>
        )}
        <Field
          label="Link de afiliado"
          htmlFor="od-l"
          hint={offer.product.affiliateUrl ?? 'Nenhum link registrado.'}
        >
          <div className="flex gap-2">
            <Input
              id="od-l"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://"
            />
            <Button
              variant="secondary"
              disabled={!link.trim()}
              loading={m.isPending}
              onClick={() => {
                run(`/radar/products/${offer.product.id}/links`, { url: link });
                setLink('');
              }}
            >
              Salvar
            </Button>
          </div>
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={offer.status !== 'PENDING_REVIEW'}
            onClick={() => run(`/radar/offers/${offer.id}/approve`)}
          >
            Aprovar
          </Button>
          <Button
            variant="danger"
            disabled={offer.status === 'REJECTED'}
            onClick={() => run(`/radar/offers/${offer.id}/reject`)}
          >
            Rejeitar
          </Button>
          <a
            href={offer.product.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
          >
            Ver anúncio <ExternalLink className="h-3 w-3" />
          </a>
        </div>
        <Field label="Mensagem desta oferta (vazio = modelo do nicho)" htmlFor="od-m">
          <Textarea id="od-m" rows={6} value={msg} onChange={(e) => setMsg(e.target.value)} />
          <div className="mt-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                run(`/radar/offers/${offer.id}/message`, { text: msg || null }, 'PATCH')
              }
            >
              Salvar mensagem
            </Button>
          </div>
        </Field>
        <div className="space-y-2 rounded-lg border border-border p-3">
          <p className="text-xs font-medium text-muted">Publicar em</p>
          {!options.length && (
            <p className="text-xs text-subtle">
              Este nicho não tem destinos. Cadastre em Destinos.
            </p>
          )}
          {options.map((d) => (
            <label key={d.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={sel.includes(d.id)} onChange={() => toggle(d.id)} />
              {KindLabel[d.kind]} {d.name}
              {!d.verified && <Badge tone="neutral">não verificado</Badge>}
            </label>
          ))}
          <Field
            label="Agendar para (vazio = o mais cedo que os limites permitirem)"
            htmlFor="od-w"
          >
            <Input
              id="od-w"
              type="datetime-local"
              value={when}
              onChange={(e) => setWhen(e.target.value)}
            />
          </Field>
          <Button
            disabled={!canQueue || !sel.length}
            loading={m.isPending}
            onClick={() =>
              run(`/radar/offers/${offer.id}/enqueue`, {
                destinationIds: sel,
                ...(when && { scheduledFor: new Date(when).toISOString() }),
              })
            }
          >
            Enfileirar publicação
          </Button>
          {!canQueue && (
            <p className="text-xs text-subtle">Só ofertas aprovadas podem ser enfileiradas.</p>
          )}
        </div>
        {offer.posts.length > 0 && (
          <ul className="space-y-2">
            {offer.posts.map((p) => (
              <li key={p.id} className="rounded-lg border border-border p-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-fg">
                    {KindLabel[p.kind]} {p.destinationName}
                  </span>
                  <PostBadge s={p.status} />
                </div>
                <p className="mt-1 text-subtle">
                  {p.sentAt
                    ? `Enviada ${formatDateTime(p.sentAt)}`
                    : `Prevista ${formatDateTime(p.scheduledFor)}`}{' '}
                  · tentativas {p.attempts}
                </p>
                {p.waitingReason && <p className="text-warning">{p.waitingReason}</p>}
                {p.error && <p className="text-danger">{p.error}</p>}
                <div className="mt-2 flex flex-wrap gap-2">
                  {p.status === 'QUEUED' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => run(`/radar/posts/${p.id}/cancel`)}
                    >
                      Remover da fila
                    </Button>
                  )}
                  {(p.status === 'QUEUED' || p.status === 'FAILED') && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => run(`/radar/posts/${p.id}/manual`)}
                    >
                      Publicar manualmente
                    </Button>
                  )}
                  {p.status === 'FAILED' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => run(`/radar/posts/${p.id}/retry`)}
                    >
                      Tentar de novo
                    </Button>
                  )}
                  {p.status === 'MANUAL' && (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => navigator.clipboard?.writeText(p.messageText ?? '')}
                      >
                        Copiar mensagem
                      </Button>
                      <Button size="sm" onClick={() => run(`/radar/posts/${p.id}/confirm-manual`)}>
                        Confirmo que publiquei
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
      </div>
    </Modal>
  );
}

export function RadarOffersTab() {
  const niches = useRadarNiches();
  const [f, setF] = useState({ nicheId: '', status: '', minDiscount: '', category: '', q: '' });
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const q = useRadarOffers({ ...f, page });
  const open = q.data?.items.find((o) => o.id === openId);
  const set =
    (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      setF({ ...f, [k]: e.target.value });
      setPage(1);
    };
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
          <Select aria-label="Status" value={f.status} onChange={set('status')}>
            <option value="">Todos os status</option>
            {Object.entries(OFFER_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </Select>
        </div>
        <div className="w-32">
          <Input
            aria-label="Desconto mínimo"
            placeholder="Desc. mín. %"
            inputMode="numeric"
            value={f.minDiscount}
            onChange={set('minDiscount')}
          />
        </div>
        <div className="w-36">
          <Input
            aria-label="Categoria"
            placeholder="Categoria"
            value={f.category}
            onChange={set('category')}
          />
        </div>
        <div className="w-44">
          <Input aria-label="Buscar" placeholder="Buscar produto" value={f.q} onChange={set('q')} />
        </div>
        <Button className="ml-auto" variant="secondary" onClick={() => setScheduling(true)}>
          Programar tudo
        </Button>
        <Button variant="secondary" onClick={() => setImporting(true)}>
          Importar em lote
        </Button>
        <Button onClick={() => setAdding(true)}>
          <Plus className="h-4 w-4" /> Cadastrar produto
        </Button>
      </Card>
      {!q.data ? (
        <Spinner />
      ) : !q.data.items.length ? (
        <EmptyState
          title="Nenhuma oferta"
          description="Cadastre produtos manualmente. A busca automática no Mercado Livre depende da documentação oficial e das credenciais."
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {q.data.items.map((o) => (
            <button key={o.id} onClick={() => setOpenId(o.id)} className="text-left">
              <Card className="h-full space-y-2 p-4 transition-colors hover:border-accent/50">
                <div className="flex gap-3">
                  {o.product.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={o.product.imageUrl}
                      alt=""
                      className="h-16 w-16 shrink-0 rounded-lg object-cover"
                    />
                  ) : (
                    <div className="h-16 w-16 shrink-0 rounded-lg bg-surface-3" />
                  )}
                  <div className="min-w-0">
                    <p className="line-clamp-2 text-sm font-medium text-fg">{o.product.title}</p>
                    <NicheDot color={o.nicheColor} name={o.nicheName} />
                  </div>
                </div>
                <p className="text-xs text-muted">
                  <span className="line-through">{brl(o.previousPriceCents)}</span>{' '}
                  <strong className="text-sm text-fg">{brl(o.priceCents)}</strong>{' '}
                  {o.discountPct !== null && (
                    <span className="text-success">{o.discountPct}% OFF</span>
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <OfferBadge s={o.status} />
                  {o.posts.length > 0 && <Badge tone="neutral">{o.posts.length} destino(s)</Badge>}
                </div>
              </Card>
            </button>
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
      {scheduling && <ScheduleAll onClose={() => setScheduling(false)} />}
      {importing && <ImportBatch onClose={() => setImporting(false)} />}
      {adding && <AddProduct onClose={() => setAdding(false)} />}
      {open && <OfferDetail offer={open} onClose={() => setOpenId(null)} />}
    </div>
  );
}
