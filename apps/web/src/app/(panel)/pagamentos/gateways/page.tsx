'use client';
import { useState } from 'react';
import { Copy, KeyRound, Pencil, Plus, Star, Trash2, Zap } from 'lucide-react';
import {
  PAYMENT_ACCOUNT_STATUS_LABEL,
  type PaymentAccountDTO,
  type PaymentGatewaySummaryDTO,
} from '@multizap/shared';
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
  type Tone,
} from '@multizap/ui';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useAgents } from '@/lib/ai';
import { useGateways, usePaymentMutation, type GatewaysResponse } from '@/lib/payments';

const GW_TONE: Record<PaymentGatewaySummaryDTO['status'], { tone: Tone; label: string }> = {
  ACTIVE: { tone: 'success', label: 'Ativo' },
  DISABLED: { tone: 'neutral', label: 'Desativado' },
  ATTENTION: { tone: 'warning', label: 'Atenção' },
  EMPTY: { tone: 'neutral', label: 'Não configurado' },
};
const ACC_TONE: Record<PaymentAccountDTO['status'], Tone> = {
  ACTIVE: 'success',
  DISABLED: 'neutral',
  INVALID: 'danger',
};

function AccountModal({
  account,
  providerCode,
  providerName,
  onClose,
}: {
  account: PaymentAccountDTO | null;
  providerCode: string;
  providerName: string;
  onClose: () => void;
}) {
  const m = usePaymentMutation();
  const [name, setName] = useState(account?.name ?? '');
  const [publicKey, setPublicKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [token, setToken] = useState('');
  const [isDefault, setDefault] = useState(account?.isDefault ?? false);
  const fields = m.error instanceof ApiError ? (m.error.fields ?? {}) : {};
  const err = (k: string) => fields[k]?.[0];
  const editing = !!account;
  const keysChanged = !!publicKey || !!secretKey;
  const valid =
    name.trim().length >= 2 &&
    (editing ? !keysChanged || (publicKey && secretKey) : publicKey && secretKey);

  const submit = () =>
    m.mutate(
      editing
        ? {
            path: `/payments/accounts/${account.id}`,
            method: 'PATCH',
            json: {
              name,
              ...(keysChanged && { publicKey, secretKey }),
              ...(token && { accountWebhookToken: token }),
            },
          }
        : {
            path: '/payments/accounts',
            json: {
              providerCode,
              name,
              publicKey,
              secretKey,
              enabledMethods: ['PIX'],
              isDefault,
              ...(token && { accountWebhookToken: token }),
            },
          },
      { onSuccess: onClose },
    );

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={editing ? `Editar: ${account.name}` : `Nova conta ${providerName}`}
      description="As chaves ficam cifradas no servidor e nunca voltam para esta tela."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button loading={m.isPending} disabled={!valid} onClick={submit}>
            Salvar
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Nome da conta" htmlFor="g-name" error={err('name')}>
          <Input id="g-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field
          label="Chave pública (x-public-key)"
          htmlFor="g-pub"
          error={err('publicKey')}
          hint={
            editing ? `Atual: ${account.publicKeyHint}. Deixe em branco para manter.` : undefined
          }
        >
          <Input
            id="g-pub"
            autoComplete="off"
            value={publicKey}
            onChange={(e) => setPublicKey(e.target.value)}
          />
        </Field>
        <Field
          label="Chave secreta (x-secret-key)"
          htmlFor="g-sec"
          error={err('secretKey')}
          hint={
            editing ? `Atual: ${account.secretKeyHint}. Deixe em branco para manter.` : undefined
          }
        >
          <Input
            id="g-sec"
            type="password"
            autoComplete="new-password"
            value={secretKey}
            onChange={(e) => setSecretKey(e.target.value)}
          />
        </Field>
        <Field
          label="Token do webhook da conta (opcional)"
          htmlFor="g-tok"
          error={err('accountWebhookToken')}
          hint="Se você configurou um token geral no painel da AmploPay. Cada cobrança já tem o seu próprio token."
        >
          <Input
            id="g-tok"
            type="password"
            autoComplete="off"
            placeholder={account?.hasAccountWebhookToken ? '•••••• (definido)' : ''}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
        {!editing && (
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setDefault(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-accent)]"
            />
            Usar como conta padrão (escolha automática)
          </label>
        )}
        {m.error && !Object.keys(fields).length && (
          <Alert tone="danger">{(m.error as Error).message}</Alert>
        )}
      </div>
    </Modal>
  );
}

function AccountRow({ a, base }: { a: PaymentAccountDTO; base: string }) {
  const m = usePaymentMutation<{ ok?: boolean; message?: string }>();
  const [edit, setEdit] = useState(false);
  const [copied, setCopied] = useState(false);
  const url = `${base}/${a.id}`;
  const test = m.data && 'ok' in m.data ? m.data : null;
  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{a.name}</span>
        <Badge tone={ACC_TONE[a.status]} dot>
          {PAYMENT_ACCOUNT_STATUS_LABEL[a.status]}
        </Badge>
        {a.isDefault && (
          <Badge tone="accent">
            <Star className="h-3 w-3" /> Padrão
          </Badge>
        )}
        <span className="text-xs text-subtle">
          {a.enabledMethods.join(', ')} · pública {a.publicKeyHint} · secreta {a.secretKeyHint}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span className="break-all">Webhook: {url}</span>
        <button
          type="button"
          className="inline-flex items-center gap-1 text-accent hover:underline"
          onClick={() => {
            void navigator.clipboard?.writeText(url);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          <Copy className="h-3 w-3" /> {copied ? 'Copiado' : 'Copiar'}
        </button>
      </div>
      {a.lastValidatedAt && (
        <p className="text-xs text-subtle">
          Última validação: {formatDateTime(a.lastValidatedAt)} —{' '}
          {a.lastValidationOk ? 'credenciais válidas' : (a.lastError ?? 'recusada')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          loading={m.isPending}
          onClick={() => m.mutate({ path: `/payments/accounts/${a.id}/test` })}
        >
          <Zap className="h-3.5 w-3.5" /> Testar conexão
        </Button>
        {!a.isDefault && a.status === 'ACTIVE' && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => m.mutate({ path: `/payments/accounts/${a.id}/default` })}
          >
            <Star className="h-3.5 w-3.5" /> Tornar padrão
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            m.mutate({
              path: `/payments/accounts/${a.id}`,
              method: 'PATCH',
              json: { status: a.status === 'DISABLED' ? 'ACTIVE' : 'DISABLED' },
            })
          }
        >
          {a.status === 'DISABLED' ? 'Ativar' : 'Desativar'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEdit(true)}>
          <Pencil className="h-3.5 w-3.5" /> Editar
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (
              confirm(
                `Remover a conta "${a.name}"? Com histórico de cobranças ela só é desativada.`,
              )
            )
              m.mutate({ path: `/payments/accounts/${a.id}`, method: 'DELETE' });
          }}
        >
          <Trash2 className="h-3.5 w-3.5" /> Remover
        </Button>
      </div>
      {test && <Alert tone={test.ok ? 'success' : 'danger'}>{test.message}</Alert>}
      {m.error && <Alert tone="danger">{(m.error as Error).message}</Alert>}
      {edit && (
        <AccountModal
          account={a}
          providerCode={a.gatewayCode}
          providerName={a.gatewayName}
          onClose={() => setEdit(false)}
        />
      )}
    </div>
  );
}

function AgentSelection({ data }: { data: GatewaysResponse }) {
  const agents = useAgents();
  const m = usePaymentMutation();
  const saved = useQuery({
    queryKey: ['payments', 'settings', 'agent'],
    queryFn: () =>
      api<{ settings: { scopeId: string; mode: string; gatewayAccountId: string | null }[] }>(
        '/payments/settings/agent',
      ),
  });
  const [sel, setSel] = useState<Record<string, string>>({});
  const current = (id: string) =>
    sel[id] ??
    saved.data?.settings.find((x) => x.scopeId === id && x.mode === 'MANUAL')?.gatewayAccountId ??
    '';
  const active = data.accounts.filter((a) => a.status === 'ACTIVE');
  if (!agents.data?.items.length) return null;
  return (
    <Card className="space-y-3 p-4">
      <div>
        <h2 className="text-sm font-semibold text-fg">Conta de pagamento por agente</h2>
        <p className="text-xs text-subtle">
          Automática usa a conta padrão. Manual usa sempre a conta escolhida; se ela for desativada,
          a cobrança falha em vez de trocar de conta.
        </p>
      </div>
      <div className="space-y-2">
        {agents.data.items.map((ag) => (
          <div key={ag.id} className="flex flex-wrap items-center gap-2">
            <span className="w-48 truncate text-sm text-fg">{ag.name}</span>
            <Select
              aria-label={`Conta de ${ag.name}`}
              className="max-w-xs"
              value={current(ag.id)}
              onChange={(e) => {
                const v = e.target.value;
                setSel((x) => ({ ...x, [ag.id]: v }));
                m.mutate({
                  path: `/payments/settings/agent/${ag.id}`,
                  method: 'PUT',
                  json: v ? { mode: 'MANUAL', gatewayAccountId: v } : { mode: 'AUTOMATIC' },
                });
              }}
            >
              <option value="">Automática (conta padrão)</option>
              {active.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.gatewayName} · {a.name}
                </option>
              ))}
            </Select>
          </div>
        ))}
      </div>
      {m.error && <Alert tone="danger">{(m.error as Error).message}</Alert>}
    </Card>
  );
}

export default function GatewaysPage() {
  const q = useGateways();
  const [add, setAdd] = useState<{ code: string; name: string } | null>(null);
  if (q.isLoading) return <Spinner />;
  if (q.error || !q.data)
    return <Alert tone="danger">Não foi possível carregar os gateways.</Alert>;
  const d = q.data;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const base = d.webhookBaseUrl.startsWith('http')
    ? d.webhookBaseUrl
    : `${origin}${d.webhookBaseUrl}`;

  return (
    <div className="space-y-4">
      <Alert tone="info">
        Em cada conta do provedor, cadastre o endereço de webhook mostrado abaixo. Cada cobrança vai
        com um token exclusivo e só é considerada paga depois de confirmada pelo provedor — criar a
        cobrança nunca libera o conteúdo.
      </Alert>
      {d.gateways.map((g) => {
        const accounts = d.accounts.filter((a) => a.gatewayCode === g.code);
        const st = GW_TONE[g.status];
        return (
          <Card key={g.code} className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <KeyRound className="h-4 w-4 text-muted" />
                <h2 className="text-base font-semibold text-fg">{g.name}</h2>
                {g.available ? (
                  <Badge tone={st.tone} dot>
                    {st.label}
                  </Badge>
                ) : (
                  <Badge tone="neutral">Em breve</Badge>
                )}
                {g.available && (
                  <span className="text-xs text-subtle">
                    {g.accountsCount} conta(s) · métodos: {g.methods.join(', ') || '—'}
                    {g.defaultAccountName ? ` · padrão: ${g.defaultAccountName}` : ''}
                    {g.lastActivityAt
                      ? ` · última atividade ${formatDateTime(g.lastActivityAt)}`
                      : ''}
                  </span>
                )}
              </div>
              {g.available && (
                <Button size="sm" onClick={() => setAdd({ code: g.code, name: g.name })}>
                  <Plus className="h-4 w-4" /> Adicionar conta
                </Button>
              )}
            </div>
            {!g.available ? (
              <p className="text-sm text-subtle">
                Ainda sem integração. A arquitetura permite adicionar este provedor criando apenas o
                adaptador (veja a documentação técnica).
              </p>
            ) : !accounts.length ? (
              <EmptyState
                title="Nenhuma conta cadastrada"
                description="Adicione as chaves da sua conta para começar a cobrar por PIX."
              />
            ) : (
              <div className="space-y-2">
                {accounts.map((a) => (
                  <AccountRow key={a.id} a={a} base={base} />
                ))}
              </div>
            )}
          </Card>
        );
      })}
      <AgentSelection data={d} />
      {add && (
        <AccountModal
          account={null}
          providerCode={add.code}
          providerName={add.name}
          onClose={() => setAdd(null)}
        />
      )}
    </div>
  );
}
