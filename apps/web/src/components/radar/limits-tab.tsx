'use client';
import { useEffect, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { Alert, Button, Card, Field, Input, Spinner } from '@multizap/ui';
import { hhmmToMin, minToHHMM, useRadarMutation, useRadarSettings } from '@/lib/radar';
import { Textarea } from '@/components/ai/textarea';
import { errMsg } from './common';

export function RadarLimitsTab() {
  const q = useRadarSettings();
  const m = useRadarMutation();
  const s = q.data?.settings;
  const [f, setF] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!s) return;
    setF({
      minIntervalMinutes: String(s.minIntervalMinutes),
      maxPerHour: String(s.maxPerHour),
      maxPerDay: String(s.maxPerDay),
      start: minToHHMM(s.allowedStartMin),
      end: minToHHMM(s.allowedEndMin),
      timezone: s.timezone,
      maxAttempts: String(s.maxAttempts),
      retryDelayMinutes: String(s.retryDelayMinutes),
      maxDataAgeMinutes: String(s.maxDataAgeMinutes),
      dedupeDays: String(s.dedupeDays),
      messageTemplate: s.messageTemplate,
    });
  }, [s]);
  if (!s) return <Spinner />;
  const t = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setF({ ...f, [k]: e.target.value });
  const n = (k: string) => Number(f[k]);
  const save = () =>
    m.mutate({
      path: '/radar/settings',
      method: 'PATCH',
      json: {
        minIntervalMinutes: n('minIntervalMinutes'),
        maxPerHour: n('maxPerHour'),
        maxPerDay: n('maxPerDay'),
        allowedStartMin: hhmmToMin(f.start ?? '00:00'),
        allowedEndMin: hhmmToMin(f.end ?? '00:00'),
        timezone: f.timezone,
        maxAttempts: n('maxAttempts'),
        retryDelayMinutes: n('retryDelayMinutes'),
        maxDataAgeMinutes: n('maxDataAgeMinutes'),
        dedupeDays: n('dedupeDays'),
        messageTemplate: f.messageTemplate,
      },
    });
  return (
    <div className="space-y-4">
      <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div>
          <p className="text-sm font-medium text-fg">
            {s.paused ? 'Radar pausado' : 'Radar ativo'}
          </p>
          <p className="text-xs text-subtle">
            Pausar interrompe todos os envios; a fila é mantida e retomada depois.
          </p>
        </div>
        <Button
          variant={s.paused ? 'primary' : 'secondary'}
          loading={m.isPending}
          onClick={() =>
            m.mutate({ path: '/radar/settings', method: 'PATCH', json: { paused: !s.paused } })
          }
        >
          {s.paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
          {s.paused ? 'Retomar tudo' : 'Pausar tudo'}
        </Button>
      </Card>
      <Card className="space-y-4 p-5">
        <h3 className="text-sm font-medium text-fg">Limites globais</h3>
        <p className="text-xs text-subtle">
          Nichos e destinos podem ter limites próprios, mais restritivos. Os três limites valem ao
          mesmo tempo; o teto diário é uma proteção, não uma meta.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Intervalo mínimo (min)" htmlFor="lm-i">
            <Input
              id="lm-i"
              inputMode="numeric"
              value={f.minIntervalMinutes ?? ''}
              onChange={t('minIntervalMinutes')}
            />
          </Field>
          <Field label="Máximo por hora" htmlFor="lm-h">
            <Input
              id="lm-h"
              inputMode="numeric"
              value={f.maxPerHour ?? ''}
              onChange={t('maxPerHour')}
            />
          </Field>
          <Field label="Máximo por dia" htmlFor="lm-d">
            <Input
              id="lm-d"
              inputMode="numeric"
              value={f.maxPerDay ?? ''}
              onChange={t('maxPerDay')}
            />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Horário permitido — início" htmlFor="lm-s">
            <Input id="lm-s" type="time" value={f.start ?? ''} onChange={t('start')} />
          </Field>
          <Field label="Horário permitido — fim" htmlFor="lm-e" hint="Início = fim: o dia todo.">
            <Input id="lm-e" type="time" value={f.end ?? ''} onChange={t('end')} />
          </Field>
          <Field label="Fuso horário" htmlFor="lm-tz">
            <Input id="lm-tz" value={f.timezone ?? ''} onChange={t('timezone')} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Tentativas por envio" htmlFor="lm-a">
            <Input
              id="lm-a"
              inputMode="numeric"
              value={f.maxAttempts ?? ''}
              onChange={t('maxAttempts')}
            />
          </Field>
          <Field label="Espera entre tentativas (min)" htmlFor="lm-r">
            <Input
              id="lm-r"
              inputMode="numeric"
              value={f.retryDelayMinutes ?? ''}
              onChange={t('retryDelayMinutes')}
            />
          </Field>
          <Field label="Idade máx. dos dados (min)" htmlFor="lm-g">
            <Input
              id="lm-g"
              inputMode="numeric"
              value={f.maxDataAgeMinutes ?? ''}
              onChange={t('maxDataAgeMinutes')}
            />
          </Field>
          <Field label="Evitar repetir (dias)" htmlFor="lm-x">
            <Input
              id="lm-x"
              inputMode="numeric"
              value={f.dedupeDays ?? ''}
              onChange={t('dedupeDays')}
            />
          </Field>
        </div>
      </Card>
      <Card className="space-y-3 p-5">
        <h3 className="text-sm font-medium text-fg">Modelo de mensagem global</h3>
        <Field
          label="Texto"
          htmlFor="lm-t"
          hint="Variáveis: {{produto}} {{preco_anterior}} {{preco_atual}} {{desconto}} {{link}}"
        >
          <Textarea
            id="lm-t"
            rows={11}
            value={f.messageTemplate ?? ''}
            onChange={t('messageTemplate')}
          />
        </Field>
      </Card>
      {m.error && <Alert tone="danger">{errMsg(m.error)}</Alert>}
      {m.isSuccess && !m.isPending && <Alert tone="success">Configurações salvas.</Alert>}
      <Button loading={m.isPending} onClick={save}>
        Salvar configurações
      </Button>
    </div>
  );
}
