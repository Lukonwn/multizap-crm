'use client';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { AlertTriangle } from 'lucide-react';
import { outputHandles, type NodeType } from '@multizap/shared';
import { cn } from '@multizap/ui';
import { NODE_META } from './catalog';
import { useCanvas } from './context';

export type FlowNodeData = Record<string, unknown>;
export type RFNode = Node<FlowNodeData, NodeType>;

const TONE: Record<string, string> = {
  emerald: 'bg-emerald-500/15 text-emerald-400',
  sky: 'bg-sky-500/15 text-sky-400',
  amber: 'bg-amber-500/15 text-amber-400',
  violet: 'bg-violet-500/15 text-violet-400',
  neutral: 'bg-white/10 text-muted',
};

const HANDLE_LABEL: Record<string, string> = {
  out: '',
  timeout: 'Sem resposta',
  paid: 'Pago',
  unpaid: 'Não pago',
};
const handleLabel = (h: string) => HANDLE_LABEL[h] ?? `Caminho ${h.replace('b', '')}`;

const brl = (cents: unknown) =>
  (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const secs = (n: unknown) => {
  const v = Number(n || 0);
  if (v >= 3600 && v % 3600 === 0) return `${v / 3600} h`;
  if (v >= 60 && v % 60 === 0) return `${v / 60} min`;
  return `${v} s`;
};

/** Resumo de uma linha do que o bloco faz (aparece dentro do cartão). */
export function summary(type: NodeType, d: FlowNodeData): string {
  const t = (k: string) => String(d[k] ?? '').trim();
  switch (type) {
    case 'start':
      return 'Quando o usuário inicia';
    case 'text':
      return t('text') || 'Escreva a mensagem…';
    case 'image':
    case 'video':
    case 'audio':
    case 'document':
      return t('assetName') || 'Escolha um arquivo…';
    case 'typing':
      return `Digitando por ${secs(d.seconds)}`;
    case 'ask':
      return t('text') ? `${t('text')}  →  {{${t('saveAs')}}}` : 'Escreva a pergunta…';
    case 'delay':
      return `Esperar ${secs(d.seconds)}`;
    case 'randomizer':
      return `Sorteia entre ${d.branches ?? 2} caminhos`;
    case 'goto': {
      return t('targetId') ? `Ir para o bloco ${t('targetId')}` : 'Escolha o destino…';
    }
    case 'payment':
      return `${brl(d.amountCents)}${t('productName') ? ` · ${t('productName')}` : ''} · PIX`;
    case 'delivery':
      return t('text') || (t('assetName') ? t('assetName') : 'Configure o conteúdo…');
    case 'note':
      return t('text') || 'Anotação…';
  }
}

export function FlowNode({ id, type, data, selected }: NodeProps<RFNode>) {
  const nodeType = type as NodeType;
  const { mode, problems, stats, readOnly } = useCanvas();
  const meta = NODE_META[nodeType];
  const Icon = meta.icon;
  const outs = outputHandles(nodeType, data as { branches?: number });
  const warn = problems[id]?.[0];
  const st = stats[id];
  const isStart = nodeType === 'start';
  const isNote = nodeType === 'note';

  return (
    <div
      className={cn(
        'w-[250px] rounded-xl border bg-surface text-fg shadow-card transition-colors',
        isStart ? 'border-emerald-500/60' : 'border-border-strong',
        isNote && 'border-dashed bg-warning-soft',
        selected && 'ring-2 ring-accent',
        warn && mode === 'edit' && 'border-danger/70',
      )}
    >
      {!isStart && !isNote && (
        <Handle
          type="target"
          position={Position.Left}
          isConnectable={!readOnly}
          className="!h-3 !w-3 !border-2 !border-surface !bg-muted"
        />
      )}
      <div className="flex items-center gap-2 px-3 py-2">
        <span
          className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-lg', TONE[meta.tone])}
        >
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{meta.label}</p>
          <p className="line-clamp-2 break-words text-xs text-muted">{summary(nodeType, data)}</p>
        </div>
        {warn && mode === 'edit' && (
          <span title={warn} className="text-danger">
            <AlertTriangle className="h-4 w-4" aria-label={warn} />
          </span>
        )}
      </div>
      {mode === 'stats' && st && (
        <div className="flex gap-3 border-t border-border px-3 py-1.5 text-[11px]">
          <span className="text-fg">{st.reached} passaram</span>
          {st.waiting > 0 && <span className="text-warning">{st.waiting} aguardando</span>}
          {st.errors > 0 && <span className="text-danger">{st.errors} erro(s)</span>}
        </div>
      )}
      {mode === 'stats' && !st && !isNote && (
        <div className="border-t border-border px-3 py-1.5 text-[11px] text-subtle">
          Ninguém passou ainda
        </div>
      )}
      {outs.length > 0 && (
        <ul className="border-t border-border py-1">
          {outs.map((h) => (
            <li
              key={h}
              className="relative flex h-6 items-center justify-end pr-4 text-[11px] text-muted"
            >
              {handleLabel(h)}
              <Handle
                id={h}
                type="source"
                position={Position.Right}
                isConnectable={!readOnly}
                className={cn(
                  '!h-3 !w-3 !border-2 !border-surface',
                  h === 'paid'
                    ? '!bg-success'
                    : h === 'unpaid' || h === 'timeout'
                      ? '!bg-warning'
                      : '!bg-accent',
                )}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const nodeTypes = Object.fromEntries(
  (Object.keys(NODE_META) as NodeType[]).map((t) => [t, FlowNode]),
) as Record<NodeType, typeof FlowNode>;
