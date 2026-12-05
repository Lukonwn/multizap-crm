import type { PaymentStatusValue } from './types';

const TERMINAL: PaymentStatusValue[] = [
  'FAILED',
  'EXPIRED',
  'CANCELED',
  'REFUNDED',
  'CHARGED_BACK',
];

export const isTerminal = (s: PaymentStatusValue) => TERMINAL.includes(s);

/**
 * Pode a transação ir de `from` para `to`? O provedor é a fonte da verdade (um PIX pago depois de
 * marcado como expirado deve ser aceito), mas nunca se volta atrás de reembolso/chargeback nem
 * de "pago" para "pendente".
 */
export function canTransition(from: PaymentStatusValue, to: PaymentStatusValue): boolean {
  if (from === to) return false;
  if (from === 'REFUNDED' || from === 'CHARGED_BACK') return false;
  if (from === 'COMPLETED') return to === 'REFUNDED' || to === 'CHARGED_BACK';
  if (to === 'CREATING') return false;
  if (to === 'PENDING') return from === 'CREATING';
  return true; // CREATING/PENDING/FAILED/EXPIRED/CANCELED → qualquer desfecho informado pelo provedor
}

/** Saídas do bloco "Aguardar pagamento" para cada status final. */
export function waitOutcome(s: PaymentStatusValue): string | null {
  switch (s) {
    case 'COMPLETED':
      return 'COMPLETED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'CANCELED':
      return 'CANCELED';
    case 'FAILED':
      return 'FAILED';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'CHARGED_BACK':
      return 'CHARGED_BACK';
    default:
      return null;
  }
}
