import { randomUUID } from 'node:crypto';
import type { PaymentGatewayAccount, PrismaClient } from '@multizap/database';
import type { CredentialCipher } from '@multizap/shared/crypto';
import { EngineError } from './engine/errors';
import { getAdapter, providerCatalog } from './registry';
import type { Credentials, PaymentMethod } from './types';

export const accountAad = (id: string) => `payment:account:${id}:credentials`;
export const accountWebhookAad = (id: string) => `payment:account:${id}:webhook-token`;

export interface AccountInput {
  providerCode: string;
  name: string;
  publicKey: string;
  secretKey: string;
  enabledMethods: PaymentMethod[];
  isDefault?: boolean;
  accountWebhookToken?: string;
}

const hint = (v: string) => `…${v.slice(-4)}`;
const isUnique = (e: unknown) => (e as { code?: string })?.code === 'P2002';

/**
 * Gateway Manager: cadastra provedores e contas (várias por provedor), guarda as chaves cifradas,
 * valida credenciais, define o padrão e consulta o estado das integrações. Os segredos só saem daqui
 * por `loadCredentials`, usado no backend; nenhuma resposta pública os contém.
 */
export class GatewayManager {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly cipher: CredentialCipher,
  ) {}

  /** Garante o registro do provedor e das capacidades do adaptador no banco. */
  async ensureGateway(code: string) {
    const adapter = getAdapter(code);
    if (!adapter)
      throw new EngineError(
        'PROVIDER_UNKNOWN',
        'Este provedor ainda não tem integração disponível.',
      );
    const gateway = await this.prisma.paymentGateway.upsert({
      where: { code },
      create: { code, name: adapter.name },
      update: {},
    });
    const caps = adapter.getCapabilities();
    for (const method of caps.methods)
      await this.prisma.paymentGatewayCapability.upsert({
        where: { gatewayId_method: { gatewayId: gateway.id, method } },
        create: { gatewayId: gateway.id, method, operations: caps.operations },
        update: { operations: caps.operations },
      });
    return gateway;
  }

  private assertMethods(code: string, methods: PaymentMethod[]) {
    const caps = getAdapter(code)!.getCapabilities();
    const bad = methods.filter((m) => !caps.methods.includes(m));
    if (bad.length)
      throw new EngineError('METHOD_NOT_ENABLED', `O provedor não suporta: ${bad.join(', ')}.`);
  }

  async createAccount(input: AccountInput): Promise<PaymentGatewayAccount> {
    const gateway = await this.ensureGateway(input.providerCode);
    this.assertMethods(input.providerCode, input.enabledMethods);
    const id = randomUUID();
    const credentialsEnc = new Uint8Array(
      this.cipher.encrypt(
        JSON.stringify({ publicKey: input.publicKey, secretKey: input.secretKey }),
        accountAad(id),
      ),
    );
    try {
      const account = await this.prisma.$transaction(async (tx) => {
        if (input.isDefault)
          await tx.paymentGatewayAccount.updateMany({ data: { isDefault: false } });
        return tx.paymentGatewayAccount.create({
          data: {
            id,
            gatewayId: gateway.id,
            name: input.name,
            credentialsEnc,
            keyVersion: this.cipher.keyVersion,
            publicKeyHint: hint(input.publicKey),
            secretKeyHint: hint(input.secretKey),
            enabledMethods: input.enabledMethods,
            isDefault: !!input.isDefault,
            ...(input.accountWebhookToken && {
              accountWebhookTokenEnc: new Uint8Array(
                this.cipher.encrypt(input.accountWebhookToken, accountWebhookAad(id)),
              ),
            }),
          },
        });
      });
      if (input.isDefault) {
        await this.prisma.paymentGateway.updateMany({ data: { isDefault: false } });
        await this.prisma.paymentGateway.update({
          where: { id: gateway.id },
          data: { isDefault: true },
        });
      }
      return account;
    } catch (err) {
      if (isUnique(err))
        throw new EngineError('NAME_TAKEN', 'Já existe uma conta com este nome neste provedor.');
      throw err;
    }
  }

  async updateAccount(
    id: string,
    patch: {
      name?: string;
      publicKey?: string;
      secretKey?: string;
      enabledMethods?: PaymentMethod[];
      status?: 'ACTIVE' | 'DISABLED';
      accountWebhookToken?: string | null;
    },
  ) {
    const account = await this.get(id);
    if (patch.enabledMethods) this.assertMethods(account.gateway.code, patch.enabledMethods);
    if ((patch.publicKey && !patch.secretKey) || (!patch.publicKey && patch.secretKey))
      throw new EngineError('VALIDATION', 'Para trocar as chaves, informe a pública e a secreta.');
    const data: Record<string, unknown> = {};
    if (patch.name) data.name = patch.name;
    if (patch.enabledMethods) data.enabledMethods = patch.enabledMethods;
    if (patch.status) data.status = patch.status;
    if (patch.publicKey && patch.secretKey) {
      data.credentialsEnc = new Uint8Array(
        this.cipher.encrypt(
          JSON.stringify({ publicKey: patch.publicKey, secretKey: patch.secretKey }),
          accountAad(id),
        ),
      );
      data.keyVersion = this.cipher.keyVersion;
      data.publicKeyHint = hint(patch.publicKey);
      data.secretKeyHint = hint(patch.secretKey);
      // Chaves novas: precisam ser validadas de novo.
      data.status = patch.status ?? 'ACTIVE';
      data.lastValidationOk = null;
      data.lastValidatedAt = null;
      data.lastError = null;
    }
    if (patch.accountWebhookToken !== undefined)
      data.accountWebhookTokenEnc = patch.accountWebhookToken
        ? new Uint8Array(this.cipher.encrypt(patch.accountWebhookToken, accountWebhookAad(id)))
        : null;
    try {
      return await this.prisma.paymentGatewayAccount.update({ where: { id }, data });
    } catch (err) {
      if (isUnique(err))
        throw new EngineError('NAME_TAKEN', 'Já existe uma conta com este nome neste provedor.');
      throw err;
    }
  }

  /** Define a conta (e o gateway dela) padrão do modo automático. Só uma conta é padrão. */
  async setDefault(id: string) {
    const account = await this.get(id);
    if (account.status !== 'ACTIVE')
      throw new EngineError('ACCOUNT_DISABLED', 'Só uma conta ativa pode ser a padrão.');
    await this.prisma.$transaction([
      this.prisma.paymentGatewayAccount.updateMany({ data: { isDefault: false } }),
      this.prisma.paymentGatewayAccount.update({ where: { id }, data: { isDefault: true } }),
      this.prisma.paymentGateway.updateMany({ data: { isDefault: false } }),
      this.prisma.paymentGateway.update({
        where: { id: account.gatewayId },
        data: { isDefault: true },
      }),
    ]);
  }

  async get(id: string) {
    const account = await this.prisma.paymentGatewayAccount.findUnique({
      where: { id },
      include: { gateway: true },
    });
    if (!account) throw new EngineError('ACCOUNT_NOT_FOUND', 'Conta de pagamento não encontrada.');
    return account;
  }

  /** Chaves em texto, só para o backend chamar o provedor. */
  loadCredentials(account: Pick<PaymentGatewayAccount, 'id' | 'credentialsEnc'>): Credentials {
    try {
      return JSON.parse(
        this.cipher
          .decrypt(Buffer.from(account.credentialsEnc), accountAad(account.id))
          .toString('utf8'),
      ) as Credentials;
    } catch {
      throw new EngineError(
        'CREDENTIALS_UNREADABLE',
        'As chaves salvas não puderam ser lidas. Cadastre-as novamente.',
      );
    }
  }

  accountWebhookToken(
    account: Pick<PaymentGatewayAccount, 'id' | 'accountWebhookTokenEnc'>,
  ): string | null {
    if (!account.accountWebhookTokenEnc) return null;
    try {
      return this.cipher
        .decrypt(Buffer.from(account.accountWebhookTokenEnc), accountWebhookAad(account.id))
        .toString('utf8');
    } catch {
      return null;
    }
  }

  /** Testa as credenciais no provedor e registra o resultado (sem expor as chaves). */
  async testAccount(id: string): Promise<{ ok: boolean; message: string }> {
    const account = await this.get(id);
    const adapter = getAdapter(account.gateway.code);
    if (!adapter) throw new EngineError('PROVIDER_UNKNOWN', 'Provedor sem integração disponível.');
    const result = await adapter.validateCredentials(this.loadCredentials(account));
    await this.prisma.paymentGatewayAccount.update({
      where: { id },
      data: {
        lastValidatedAt: new Date(),
        lastValidationOk: result.ok,
        lastError: result.ok ? null : result.message.slice(0, 300),
        // Credenciais recusadas marcam a conta como inválida; válidas reativam uma conta inválida.
        ...(result.ok && account.status === 'INVALID' && { status: 'ACTIVE' }),
        ...(!result.ok &&
          /recusadas|inválid/i.test(result.message) &&
          account.status === 'ACTIVE' && { status: 'INVALID' }),
      },
    });
    return result;
  }

  async deleteAccount(id: string): Promise<'deleted' | 'disabled'> {
    await this.get(id);
    const used = await this.prisma.paymentTransaction.count({ where: { gatewayAccountId: id } });
    if (used > 0) {
      // Há histórico financeiro: não apaga, só desativa (e tira de padrão).
      await this.prisma.paymentGatewayAccount.update({
        where: { id },
        data: { status: 'DISABLED', isDefault: false },
      });
      return 'disabled';
    }
    await this.prisma.paymentGatewayAccount.delete({ where: { id } });
    return 'deleted';
  }

  /** Cartões do painel: provedores cadastrados + opções ainda sem adaptador. */
  async overview() {
    const [gateways, accounts] = await Promise.all([
      this.prisma.paymentGateway.findMany(),
      this.prisma.paymentGatewayAccount.findMany({ orderBy: { createdAt: 'asc' } }),
    ]);
    return providerCatalog().map((p) => {
      const g = gateways.find((x) => x.code === p.code);
      const accs = g ? accounts.filter((a) => a.gatewayId === g.id) : [];
      const active = accs.filter((a) => a.status === 'ACTIVE');
      const bad = accs.some((a) => a.status === 'INVALID');
      return {
        id: g?.id ?? null,
        code: p.code,
        name: p.name,
        available: p.available,
        enabled: g?.enabled ?? false,
        accountsCount: accs.length,
        activeAccounts: active.length,
        methods: [...new Set(active.flatMap((a) => a.enabledMethods))],
        status: !accs.length
          ? ('EMPTY' as const)
          : bad
            ? ('ATTENTION' as const)
            : active.length
              ? ('ACTIVE' as const)
              : ('DISABLED' as const),
        isDefault: !!accs.find((a) => a.isDefault),
        defaultAccountName: accs.find((a) => a.isDefault)?.name ?? null,
        lastActivityAt:
          accs
            .map((a) => a.lastActivityAt)
            .filter((d): d is Date => !!d)
            .sort((a, b) => b.getTime() - a.getTime())[0]
            ?.toISOString() ?? null,
      };
    });
  }
}
