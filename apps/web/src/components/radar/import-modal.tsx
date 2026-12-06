'use client';
import { useMemo, useState } from 'react';
import { parseRadarImport } from '@multizap/shared';
import { Alert, Badge, Button, Field, Modal, Select } from '@multizap/ui';
import { brl, useRadarMutation, useRadarNiches } from '@/lib/radar';
import { Textarea } from '@/components/ai/textarea';
import { errMsg } from './common';

const EXAMPLE =
  'Perfume Exemplo 100ml | R$ 80,00 | R$ 100,00 | https://produto.mercadolivre.com.br/MLB-123-exemplo | https://meli.la/xxxxxxx | https://http2.mlstatic.com/foto.jpg';

export function ImportBatch({ onClose }: { onClose: () => void }) {
  const niches = useRadarNiches();
  const m = useRadarMutation<{
    results: { index: number; ok: boolean; status?: string; error?: string }[];
  }>();
  const [nicheId, setNicheId] = useState('');
  const [text, setText] = useState('');
  const rows = useMemo(() => parseRadarImport(text), [text]);
  const valid = rows.filter((r) => r.ok);
  const done = m.data?.results;
  const send = () => {
    m.mutate({
      path: '/radar/products/import',
      json: {
        items: valid.map((r) => ({
          nicheId,
          title: r.title,
          url: r.url,
          priceCents: r.priceCents,
          previousPriceCents: r.previousPriceCents,
          affiliateUrl: r.affiliateUrl,
          imageUrl: r.imageUrl,
        })),
      },
    });
  };
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Importar ofertas em lote"
      className="max-w-3xl"
      footer={
        done ? (
          <Button onClick={onClose}>Fechar</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button loading={m.isPending} disabled={!nicheId || !valid.length} onClick={send}>
              Importar {valid.length || ''} oferta(s)
            </Button>
          </>
        )
      }
    >
      <div className="max-h-[72vh] space-y-3 overflow-y-auto pr-1 text-sm">
        {done ? (
          <>
            <Alert tone={done.every((r) => r.ok) ? 'success' : 'warning'}>
              {done.filter((r) => r.ok).length} de {done.length} importadas. As ofertas entram para
              revisão: aprove e programe na aba Ofertas.
            </Alert>
            <ul className="space-y-1 text-xs">
              {done
                .filter((r) => !r.ok)
                .map((r) => (
                  <li key={r.index} className="text-danger">
                    Linha {valid[r.index]?.line}: {r.error}
                  </li>
                ))}
            </ul>
          </>
        ) : (
          <>
            <Field label="Nicho" htmlFor="ib-n">
              <Select id="ib-n" value={nicheId} onChange={(e) => setNicheId(e.target.value)}>
                <option value="">Escolha…</option>
                {niches.data?.items.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Uma oferta por linha"
              htmlFor="ib-t"
              hint="Separe por | , tab ou ;. A ordem não importa: os links, os valores (1º = atual, 2º = anterior) e o nome são reconhecidos sozinhos. Até 100 linhas."
            >
              <Textarea
                id="ib-t"
                rows={8}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={EXAMPLE}
              />
            </Field>
            {rows.length > 0 && (
              <ul className="space-y-2">
                {rows.map((r) => (
                  <li key={r.line} className="rounded-lg border border-border p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-medium text-fg">
                        {r.title ?? '(sem nome)'}
                      </span>
                      <Badge tone={r.ok ? 'success' : 'danger'}>
                        {r.ok ? 'Pronta' : 'Recusada'} · linha {r.line}
                      </Badge>
                    </div>
                    <p className="mt-1 text-muted">
                      {brl(r.priceCents)}
                      {r.previousPriceCents ? ` (antes ${brl(r.previousPriceCents)})` : ''}
                      {r.affiliateUrl ? ' · com link de afiliado' : ''}
                    </p>
                    {r.problems.map((p) => (
                      <p key={p} className="text-danger">
                        {p}
                      </p>
                    ))}
                    {r.warnings.map((w) => (
                      <p key={w} className="text-warning">
                        {w}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
            )}
            {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
          </>
        )}
      </div>
    </Modal>
  );
}
