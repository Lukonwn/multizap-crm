export type EngineErrorCode =
  | 'VALIDATION'
  | 'PROVIDER_UNKNOWN'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_DISABLED'
  | 'ACCOUNT_INVALID'
  | 'GATEWAY_DISABLED'
  | 'METHOD_NOT_ENABLED'
  | 'NO_DEFAULT_ACCOUNT'
  | 'NAME_TAKEN'
  | 'CHARGE_FAILED'
  | 'NOT_FOUND'
  | 'NOT_REFUNDABLE'
  | 'REFUND_EXISTS'
  | 'REFUND_FAILED'
  | 'NOT_SUPPORTED'
  | 'CREDENTIALS_UNREADABLE';

/** Erro do motor, com mensagem segura e em português para exibir ao administrador. */
export class EngineError extends Error {
  constructor(
    readonly code: EngineErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}
