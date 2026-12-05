import { z } from 'zod';

/** Limites que mantêm o fluxo legível e a execução previsível. */
export const FLOW_LIMITS = { maxSteps: 60, maxDepth: 3, maxDelaySeconds: 30 * 86_400 } as const;

const id = z.string().trim().min(1).max(40);
const text = (max = 1500) => z.string().trim().min(1, 'Escreva a mensagem.').max(max);
const seconds = z.number().int().min(0).max(FLOW_LIMITS.maxDelaySeconds);

const selection = z
  .object({ mode: z.enum(['AUTOMATIC', 'MANUAL']), accountId: z.string().uuid().nullish() })
  .default({ mode: 'AUTOMATIC' });

const base = { id };
export const sendTextStep = z.object({ ...base, type: z.literal('send_text'), text: text() });
export const askStep = z.object({
  ...base,
  type: z.literal('ask'),
  text: text(),
  /** Nome da variável que guarda a resposta (ex.: "email" → {{email}}). */
  saveAs: z.string().regex(/^[a-z][a-z0-9_]{0,24}$/, 'Use letras minúsculas, números e _.'),
  timeoutSeconds: seconds.optional(),
});
export const delayStep = z.object({
  ...base,
  type: z.literal('delay'),
  seconds: seconds.min(1),
});
export const createChargeStep = z.object({
  ...base,
  type: z.literal('create_charge'),
  amountCents: z.number().int().min(100, 'Valor mínimo: R$ 1,00.').max(100_000_000),
  productName: z.string().trim().max(160).optional(),
  /** E-mail do cliente: texto fixo ou variável (ex.: {{email}}). Vazio = o configurado no servidor. */
  customerEmail: z.string().trim().max(160).optional(),
  selection,
});
export const sendPaymentStep = z.object({
  ...base,
  type: z.literal('send_payment'),
  instructions: z.string().trim().max(400).optional(),
  includeQr: z.boolean().default(true),
  includeCode: z.boolean().default(true),
});
export const waitPaymentStep = z.object({
  ...base,
  type: z.literal('wait_payment'),
  timeoutSeconds: seconds.min(60).default(3600),
});
export const releaseContentStep = z.object({
  ...base,
  type: z.literal('release_content'),
  /** Identifica o conteúdo: cada um só é liberado uma vez por venda. */
  contentKey: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'Use letras minúsculas, números, - ou _.'),
  text: text(3000),
});
export const postSaleStep = z.object({
  ...base,
  type: z.literal('post_sale'),
  text: text(),
  delaySeconds: seconds.optional(),
});
export const endStep = z.object({ ...base, type: z.literal('end') });

export type SimpleStep =
  | z.infer<typeof sendTextStep>
  | z.infer<typeof askStep>
  | z.infer<typeof delayStep>
  | z.infer<typeof createChargeStep>
  | z.infer<typeof sendPaymentStep>
  | z.infer<typeof waitPaymentStep>
  | z.infer<typeof releaseContentStep>
  | z.infer<typeof postSaleStep>
  | z.infer<typeof endStep>;

export interface ConditionStep {
  id: string;
  type: 'payment_condition';
  /** Verdadeiro quando o pagamento está em um destes status. */
  statuses: string[];
  then: Step[];
  else: Step[];
}
export type Step = SimpleStep | ConditionStep;

const simpleSchema = z.discriminatedUnion('type', [
  sendTextStep,
  askStep,
  delayStep,
  createChargeStep,
  sendPaymentStep,
  waitPaymentStep,
  releaseContentStep,
  postSaleStep,
  endStep,
]);

export const PAYMENT_CONDITION_STATUSES = [
  'COMPLETED',
  'PENDING',
  'EXPIRED',
  'CANCELED',
  'FAILED',
  'REFUNDED',
  'CHARGED_BACK',
  'TIMEOUT',
] as const;

const stepSchema: z.ZodType<Step, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.union([
    z.object({
      id,
      type: z.literal('payment_condition'),
      statuses: z.array(z.enum(PAYMENT_CONDITION_STATUSES)).min(1, 'Escolha ao menos um status.'),
      then: z.array(stepSchema).default([]),
      else: z.array(stepSchema).default([]),
    }),
    simpleSchema,
  ]),
) as z.ZodType<Step, z.ZodTypeDef, unknown>;

export const flowDefinitionSchema = z.object({
  steps: z.array(stepSchema).max(FLOW_LIMITS.maxSteps),
});
export type FlowDefinition = { steps: Step[] };

export interface Problem {
  stepId: string | null;
  message: string;
}

/**
 * Regras que dependem da ordem dos passos. Um fluxo só pode ser ativado sem problemas.
 * Ex.: enviar pagamento exige uma cobrança criada antes; liberar conteúdo exige esperar o pagamento.
 */
export function validateDefinition(def: FlowDefinition): Problem[] {
  const problems: Problem[] = [];
  const ids = new Set<string>();
  let total = 0;
  const walk = (steps: Step[], depth: number, state: { charge: boolean; waited: boolean }) => {
    if (depth > FLOW_LIMITS.maxDepth)
      problems.push({
        stepId: null,
        message: `Condições aninhadas demais (máximo ${FLOW_LIMITS.maxDepth}).`,
      });
    for (const s of steps) {
      total++;
      if (ids.has(s.id))
        problems.push({ stepId: s.id, message: 'Identificador de passo repetido.' });
      ids.add(s.id);
      if (s.type === 'create_charge') state.charge = true;
      if (s.type === 'send_payment' && !state.charge)
        problems.push({
          stepId: s.id,
          message: 'Enviar pagamento precisa de "Criar cobrança" antes.',
        });
      if (s.type === 'wait_payment') {
        if (!state.charge)
          problems.push({
            stepId: s.id,
            message: 'Aguardar pagamento precisa de "Criar cobrança" antes.',
          });
        state.waited = true;
      }
      if (s.type === 'payment_condition') {
        if (!state.waited)
          problems.push({
            stepId: s.id,
            message: 'A condição de pagamento precisa de "Aguardar pagamento" antes.',
          });
        walk(s.then, depth + 1, { ...state });
        walk(s.else, depth + 1, { ...state });
      }
      if (s.type === 'release_content' && !state.waited)
        problems.push({
          stepId: s.id,
          message: 'Liberar conteúdo precisa de "Aguardar pagamento" antes.',
        });
      if (s.type === 'post_sale' && !state.waited)
        problems.push({ stepId: s.id, message: 'Pós-venda só depois de "Aguardar pagamento".' });
    }
  };
  walk(def.steps, 1, { charge: false, waited: false });
  if (!def.steps.length) problems.push({ stepId: null, message: 'O fluxo não tem passos.' });
  if (total > FLOW_LIMITS.maxSteps)
    problems.push({ stepId: null, message: `Passos demais (máximo ${FLOW_LIMITS.maxSteps}).` });
  return problems;
}

/** Instrução do programa executado: passos simples ou saltos da condição. */
export type Instruction =
  | { op: 'step'; id: string; step: SimpleStep }
  | { op: 'if'; id: string; statuses: string[]; elseTo: number }
  | { op: 'jump'; to: number };

/** Transforma a árvore em uma lista com saltos (a execução guarda só o índice atual). */
export function compile(def: FlowDefinition): Instruction[] {
  const out: Instruction[] = [];
  const emit = (steps: Step[]) => {
    for (const s of steps) {
      if (s.type !== 'payment_condition') {
        out.push({ op: 'step', id: s.id, step: s });
        continue;
      }
      const cond: Instruction & { op: 'if' } = {
        op: 'if',
        id: s.id,
        statuses: s.statuses,
        elseTo: -1,
      };
      out.push(cond);
      emit(s.then);
      const jump: Instruction & { op: 'jump' } = { op: 'jump', to: -1 };
      out.push(jump);
      cond.elseTo = out.length;
      emit(s.else);
      jump.to = out.length;
    }
  };
  emit(def.steps);
  return out;
}

const ACCENTS = /[̀-ͯ]/g;
/** Minúsculas e sem acentos: "Quero o Guia!" → "quero o guia". */
export const flowNormalize = (v: string) =>
  v
    .normalize('NFD')
    .replace(ACCENTS, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Palavra-chave por palavra inteira (ou frase inteira): "guia" casa "quero o guia", não "guiado". */
export function matchesKeyword(message: string, keywords: string[]): boolean {
  const hay = ` ${flowNormalize(message)} `;
  return keywords.some((k) => {
    const n = flowNormalize(k);
    return n.length > 0 && hay.includes(` ${n} `);
  });
}

/** Troca {{variavel}} pelo valor; o que não existe vira vazio (nunca mostra "{{...}}"). */
export function renderFlowText(
  tpl: string,
  vars: Record<string, string | number | null | undefined>,
) {
  return tpl.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/gi, (_m, k: string) =>
    String(vars[k.toLowerCase()] ?? ''),
  );
}
