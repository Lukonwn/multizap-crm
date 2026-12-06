'use client';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Modal, Spinner } from '@multizap/ui';
import { formatDateTime } from '@/lib/format';
import { useRadarMutation } from '@/lib/radar';
import { errMsg } from './common';

interface Plan {
  scheduled: number;
  items: {
    offerId: string;
    title: string;
    at: string | null;
    scheduled: boolean;
    reason: string | null;
  }[];
}

export function ScheduleAll({ onClose }: { onClose: () => void }) {
  const m = useRadarMutation<Plan>();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [done, setDone] = useState<Plan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    m.mutateAsync({ path: '/radar/schedule', json: { dryRun: true } })
      .then(setPlan)
      .catch((e) => setErr(errMsg(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const fits = plan?.items.filter((i) => !i.reason) ?? [];
  const confirm = () =>
    m
      .mutateAsync({ path: '/radar/schedule', json: {} })
      .then(setDone)
      .catch((e) => setErr(errMsg(e)));
  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="Programar tudo"
      className="max-w-2xl"
      footer={
        done ? (
          <Button onClick={onClose}>Fechar</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button loading={m.isPending && !!plan} disabled={!fits.length} onClick={confirm}>
              Programar {fits.length || ''} oferta(s)
            </Button>
          </>
        )
      }
    >
      <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1 text-sm">
        {err && <Alert tone="danger">{err}</Alert>}
        {!plan && !err && <Spinner />}
        {done && (
          <Alert tone="success">
            {done.scheduled} oferta(s) na fila. O Radar publica uma por vez, respeitando intervalo,
            limites por hora e por dia e o horário permitido. Os horários são previsões: limites de
            nicho e de destino podem atrasar um pouco.
          </Alert>
        )}
        {plan && !done && (
          <p className="text-xs text-subtle">
            Previsão com os seus limites atuais. Nada foi enviado ainda; confirme para colocar na
            fila.
          </p>
        )}
        {(done ?? plan)?.items.map((i) => (
          <div key={i.offerId} className="rounded-lg border border-border p-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-fg">{i.title}</span>
              {i.reason ? (
                <Badge tone="warning">Não programada</Badge>
              ) : (
                <Badge tone="success">{i.at ? formatDateTime(i.at) : '—'}</Badge>
              )}
            </div>
            {i.reason && <p className="mt-1 text-warning">{i.reason}</p>}
          </div>
        ))}
      </div>
    </Modal>
  );
}
