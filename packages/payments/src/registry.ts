import type { PaymentAdapter } from './types';

const adapters = new Map<string, PaymentAdapter>();

/** Registra um adaptador. Adicionar um provedor novo = criar o adaptador e registrá-lo aqui. */
export function registerAdapter(adapter: PaymentAdapter): void {
  adapters.set(adapter.code, adapter);
}

export function getAdapter(code: string): PaymentAdapter | undefined {
  return adapters.get(code);
}

export function listAdapters(): PaymentAdapter[] {
  return [...adapters.values()];
}

/** Provedores que o painel mostra. Só os com adaptador registrado são funcionais. */
const PLANNED = [
  { code: 'mercadopago', name: 'Mercado Pago' },
  { code: 'stripe', name: 'Stripe' },
  { code: 'pagbank', name: 'PagBank' },
];

export interface ProviderOption {
  code: string;
  name: string;
  /** true = tem adaptador (funciona). false = só uma opção disponível para implementação. */
  available: boolean;
}

export function providerCatalog(): ProviderOption[] {
  const real = listAdapters().map((a) => ({ code: a.code, name: a.name, available: true }));
  const planned = PLANNED.filter((p) => !adapters.has(p.code)).map((p) => ({
    ...p,
    available: false,
  }));
  return [...real, ...planned];
}
