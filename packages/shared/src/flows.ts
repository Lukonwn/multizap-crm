import { z } from 'zod';

/** Limites que mantêm o fluxo legível e a execução previsível. */
export const FLOW_LIMITS = { maxNodes: 120, maxDelaySeconds: 30 * 86_400, maxBranches: 5 } as const;

const seconds = z.number().int().min(0).max(FLOW_LIMITS.maxDelaySeconds);
const text = (max = 1500) => z.string().trim().min(1, 'Escreva a mensagem.').max(max);
const mediaData = z.object({
  assetId: z.string().uuid('Escolha um arquivo da biblioteca.'),
  assetName: z.string().max(200).optional(),
  caption: z.string().trim().max(1000).optional(),
});
const selection = z
  .object({ mode: z.enum(['AUTOMATIC', 'MANUAL']), accountId: z.string().uuid().nullish() })
  .default({ mode: 'AUTOMATIC' });

/** Dados de cada tipo de bloco. `start` e `note` não executam nada. */
export const NODE_DATA = {
  start: z.object({}).passthrough(),
  text: z.object({ text: text() }),
  image: mediaData,
  video: mediaData,
  audio: mediaData,
  document: mediaData,
  typing: z.object({ seconds: seconds.min(1).max(60) }),
  ask: z.object({
    text: text(),
    /** Variável que guarda a resposta (ex.: "email" → {{email}}). */
    saveAs: z.string().regex(/^[a-z][a-z0-9_]{0,24}$/, 'Use letras minúsculas, números e _.'),
    timeoutSeconds: seconds.min(60).optional(),
  }),
  delay: z.object({ seconds: seconds.min(1) }),
  randomizer: z.object({ branches: z.number().int().min(2).max(FLOW_LIMITS.maxBranches) }),
  goto: z.object({ targetId: z.string().min(1, 'Escolha o bloco de destino.') }),
  payment: z.object({
    amountCents: z.number().int().min(100, 'Valor mínimo: R$ 1,00.').max(100_000_000),
    productName: z.string().trim().max(160).optional(),
    /** E-mail do cliente: texto ou variável (ex.: {{email}}). Vazio = o configurado no servidor. */
    customerEmail: z.string().trim().max(160).optional(),
    selection,
    instructions: z.string().trim().max(400).optional(),
    includeQr: z.boolean().default(true),
    includeCode: z.boolean().default(true),
    timeoutSeconds: seconds.min(60).default(3600),
  }),
  delivery: z.object({
    /** Cada conteúdo só é liberado uma vez por venda. */
    contentKey: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'Use letras minúsculas, números, - ou _.'),
    text: z.string().trim().max(3000).default(''),
    assetId: z.string().uuid().optional(),
    assetName: z.string().max(200).optional(),
  }),
  note: z.object({ text: z.string().max(1000).default('') }),
} as const;

export type NodeType = keyof typeof NODE_DATA;
export const NODE_TYPES = Object.keys(NODE_DATA) as NodeType[];

/** Saídas de cada bloco (nome interno → o que o editor mostra). */
export function outputHandles(type: NodeType, data?: { branches?: number }): string[] {
  switch (type) {
    case 'ask':
      return ['out', 'timeout'];
    case 'payment':
      return ['paid', 'unpaid'];
    case 'randomizer':
      return Array.from({ length: data?.branches ?? 2 }, (_, i) => `b${i + 1}`);
    case 'goto':
    case 'note':
      return [];
    default:
      return ['out'];
  }
}

export interface FlowNode {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}
export interface FlowEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
}
export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

const nodeSchema = z.object({
  id: z.string().min(1).max(40),
  type: z.enum(Object.keys(NODE_DATA) as [NodeType, ...NodeType[]]),
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  data: z.record(z.unknown()).default({}),
});
const edgeSchema = z.object({
  id: z.string().min(1).max(80),
  source: z.string().min(1).max(40),
  sourceHandle: z.string().min(1).max(20),
  target: z.string().min(1).max(40),
});

/** Formato do fluxo: lista de blocos (com posição na tela) e conexões. */
export const flowGraphSchema = z.object({
  nodes: z.array(nodeSchema).max(FLOW_LIMITS.maxNodes),
  edges: z.array(edgeSchema).max(FLOW_LIMITS.maxNodes * 6),
});

export interface Problem {
  nodeId: string | null;
  message: string;
}

export const START_ID = 'start';
export const emptyGraph = (): FlowGraph => ({
  nodes: [{ id: START_ID, type: 'start', position: { x: 0, y: 0 }, data: {} }],
  edges: [],
});

/** Lê a definição salva; o formato antigo (lista de passos) vira um fluxo vazio, com aviso. */
export function readGraph(raw: unknown): { graph: FlowGraph; legacy: boolean } {
  const g = flowGraphSchema.safeParse(raw);
  if (g.success) return { graph: g.data as FlowGraph, legacy: false };
  const legacy = !!raw && typeof raw === 'object' && 'steps' in (raw as object);
  return { graph: emptyGraph(), legacy };
}

/**
 * Regras do fluxo (um fluxo só é ativado sem problemas):
 * um início conectado; blocos completos e conectados; "Go To" com destino; e a regra do pagamento:
 * uma Entrega que vem DEPOIS de um pagamento só é alcançável pela saída "Pago".
 */
export function validateGraph(graph: FlowGraph): Problem[] {
  const problems: Problem[] = [];
  const byId = new Map<string, FlowNode>();
  for (const n of graph.nodes) {
    if (byId.has(n.id))
      problems.push({ nodeId: n.id, message: 'Identificador de bloco repetido.' });
    byId.set(n.id, n);
  }
  const starts = graph.nodes.filter((n) => n.type === 'start');
  if (starts.length !== 1)
    problems.push({ nodeId: null, message: 'O fluxo precisa de exatamente um bloco Início.' });
  if (graph.nodes.filter((n) => n.type !== 'start' && n.type !== 'note').length === 0)
    problems.push({
      nodeId: null,
      message: 'O fluxo não tem blocos. Arraste um da lista à esquerda.',
    });

  for (const n of graph.nodes) {
    const parsed = NODE_DATA[n.type].safeParse(n.data);
    if (!parsed.success)
      problems.push({
        nodeId: n.id,
        message: parsed.error.issues[0]?.message ?? 'Bloco incompleto.',
      });
    if (n.type === 'goto') {
      const t = String((n.data as { targetId?: string }).targetId ?? '');
      if (
        t &&
        (!byId.has(t) || t === n.id || ['start', 'note'].includes(byId.get(t)?.type ?? 'start'))
      )
        problems.push({ nodeId: n.id, message: 'O destino do Go To não é válido.' });
    }
  }

  const used = new Set<string>();
  const out = new Map<string, FlowEdge>();
  for (const e of graph.edges) {
    const src = byId.get(e.source);
    if (!src || !byId.has(e.target)) {
      problems.push({ nodeId: null, message: 'Há uma conexão para um bloco que não existe.' });
      continue;
    }
    if (!outputHandles(src.type, src.data as { branches?: number }).includes(e.sourceHandle))
      problems.push({ nodeId: src.id, message: 'Conexão a partir de uma saída inexistente.' });
    const k = `${e.source}:${e.sourceHandle}`;
    if (used.has(k))
      problems.push({ nodeId: src.id, message: 'Cada saída leva a um único bloco.' });
    used.add(k);
    out.set(k, e);
  }

  const start = starts[0];
  if (start) {
    if (!out.has(`${start.id}:out`))
      problems.push({ nodeId: start.id, message: 'Conecte o Início ao primeiro bloco.' });
    const next = (n: FlowNode, handle: string) => {
      const e = out.get(`${n.id}:${handle}`);
      return e ? byId.get(e.target) : undefined;
    };
    const targets = (n: FlowNode): { n: FlowNode; handle: string }[] => {
      if (n.type === 'goto') {
        const t = byId.get(String((n.data as { targetId?: string }).targetId ?? ''));
        return t ? [{ n: t, handle: 'goto' }] : [];
      }
      return outputHandles(n.type, n.data as { branches?: number }).flatMap((h) => {
        const t = next(n, h);
        return t ? [{ n: t, handle: h }] : [];
      });
    };
    // Percorre o grafo guardando (já cobrou?, já passou por "Pago"?).
    const seen = new Set<string>();
    const reached = new Set<string>();
    const stack: { n: FlowNode; charged: boolean; paid: boolean }[] = [
      { n: start, charged: false, paid: false },
    ];
    while (stack.length) {
      const cur = stack.pop()!;
      const key = `${cur.n.id}|${+cur.charged}|${+cur.paid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      reached.add(cur.n.id);
      if (cur.n.type === 'delivery' && !(cur.charged && cur.paid))
        problems.push({
          nodeId: cur.n.id,
          message: 'A Entrega só pode vir depois da saída "Pago" de um bloco de pagamento.',
        });
      for (const t of targets(cur.n)) {
        let { charged, paid } = cur;
        if (cur.n.type === 'payment') {
          charged = true;
          paid = t.handle === 'paid';
        }
        stack.push({ n: t.n, charged, paid });
      }
    }
    for (const n of graph.nodes)
      if (n.type !== 'start' && n.type !== 'note' && !reached.has(n.id))
        problems.push({ nodeId: n.id, message: 'Bloco desconectado: ligue-o ao fluxo ou apague.' });
  }
  return [...new Map(problems.map((p) => [`${p.nodeId}|${p.message}`, p])).values()];
}

/** Instrução do programa executado: cada bloco aponta, por saída, o índice da próxima. */
export interface Instruction {
  id: string;
  type: NodeType;
  data: Record<string, unknown>;
  next: Record<string, number>;
}

/** Transforma o grafo em lista de instruções (índice 0 = Início). Notas ficam de fora. */
export function compileGraph(graph: FlowGraph): Instruction[] {
  const start = graph.nodes.find((n) => n.type === 'start');
  if (!start) return [];
  const index = new Map<string, number>();
  const order: FlowNode[] = [];
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const edgeOf = new Map(graph.edges.map((e) => [`${e.source}:${e.sourceHandle}`, e.target]));
  const visit = (n: FlowNode) => {
    if (index.has(n.id)) return;
    index.set(n.id, order.length);
    order.push(n);
    const targets =
      n.type === 'goto'
        ? [String((n.data as { targetId?: string }).targetId ?? '')]
        : outputHandles(n.type, n.data as { branches?: number }).map(
            (h) => edgeOf.get(`${n.id}:${h}`) ?? '',
          );
    for (const t of targets) {
      const tn = byId.get(t);
      if (tn && tn.type !== 'note') visit(tn);
    }
  };
  visit(start);
  return order.map((n) => {
    const next: Record<string, number> = {};
    if (n.type === 'goto') {
      const t = index.get(String((n.data as { targetId?: string }).targetId ?? ''));
      if (t !== undefined) next.out = t;
    } else {
      for (const h of outputHandles(n.type, n.data as { branches?: number })) {
        const t = edgeOf.get(`${n.id}:${h}`);
        const i = t === undefined ? undefined : index.get(t);
        if (i !== undefined) next[h] = i;
      }
    }
    return { id: n.id, type: n.type, data: n.data, next };
  });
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
