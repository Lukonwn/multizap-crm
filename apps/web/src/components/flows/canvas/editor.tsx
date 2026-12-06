'use client';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Background,
  BackgroundVariant,
  ConnectionLineType,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Home,
  PanelRight,
  Pause,
  Play,
  Redo2,
  Save,
  Settings,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  compileGraph,
  emptyGraph,
  outputHandles,
  validateGraph,
  type FlowGraph,
  type NodeType,
} from '@multizap/shared';
import { Alert, Badge, Button, Field, Input, Modal, Select, cn } from '@multizap/ui';
import { Textarea } from '@/components/ai/textarea';
import { ApiError } from '@/lib/api';
import { useAccounts } from '@/lib/accounts';
import { useFlowMutation, useFlowStats, type FlowDTO } from '@/lib/flows';
import { useGateways } from '@/lib/payments';
import { NODE_META, PALETTE, defaultData, type PaletteItem } from './catalog';
import { CanvasContext } from './context';
import { Inspector } from './inspector';
import { nodeTypes, type RFNode } from './nodes';

const STATUS = {
  DRAFT: { label: 'Rascunho', tone: 'neutral' },
  ACTIVE: { label: 'Ativo', tone: 'success' },
  PAUSED: { label: 'Pausado', tone: 'warning' },
} as const;

const uid = () => `n${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
const edgeId = (source: string, handle: string) => `${source}:${handle}`;

interface Snapshot {
  nodes: RFNode[];
  edges: Edge[];
}

function toRF(g: FlowGraph): Snapshot {
  return {
    nodes: g.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      position: n.position,
      data: n.data,
      ...(n.type === 'start' && { deletable: false }),
    })) as RFNode[],
    edges: g.edges.map((e) => ({
      id: edgeId(e.source, e.sourceHandle),
      source: e.source,
      sourceHandle: e.sourceHandle,
      target: e.target,
    })),
  };
}

function toGraph(nodes: RFNode[], edges: Edge[]): FlowGraph {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type as NodeType,
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
      data: n.data,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      sourceHandle: e.sourceHandle ?? 'out',
      target: e.target,
    })),
  };
}

const edgeDefaults = {
  type: 'smoothstep',
  markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  style: { strokeWidth: 2 },
};

function Canvas({ flow }: { flow: FlowDTO }) {
  const router = useRouter();
  const rf = useReactFlow();
  const gw = useGateways();
  const accounts = useAccounts();
  const save = useFlowMutation();
  const status = useFlowMutation();
  const del = useFlowMutation();

  const initial = useMemo(() => {
    const g = flow.legacy || !flow.definition.nodes.length ? emptyGraph() : flow.definition;
    return toRF(g);
  }, [flow.definition, flow.legacy]);

  const [nodes, setNodes] = useState<RFNode[]>(initial.nodes);
  const [edges, setEdges] = useState<Edge[]>(initial.edges);
  const [name, setName] = useState(flow.name);
  const [description, setDescription] = useState(flow.description ?? '');
  const [trigger, setTrigger] = useState<FlowDTO['triggerType']>(flow.triggerType);
  const [keywords, setKeywords] = useState(flow.keywords.join(', '));
  const [accountId, setAccountId] = useState(flow.accountId ?? '');
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<'edit' | 'stats'>('edit');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panel, setPanel] = useState(true);
  const [settings, setSettings] = useState(false);
  const past = useRef<Snapshot[]>([]);
  const future = useRef<Snapshot[]>([]);
  const cur = useRef<Snapshot>(initial);
  cur.current = { nodes, edges };
  const [, bump] = useState(0);

  const stats = useFlowStats(flow.id, mode === 'stats');
  const readOnly = mode === 'stats';

  /** Guarda o estado atual para desfazer antes de uma mudança. */
  const remember = useCallback(() => {
    past.current.push({
      nodes: cur.current.nodes.map((n) => ({ ...n })),
      edges: cur.current.edges.map((e) => ({ ...e })),
    });
    if (past.current.length > 80) past.current.shift();
    future.current = [];
    bump((x) => x + 1);
  }, []);

  const mutate = useCallback(
    (fn: (s: Snapshot) => Snapshot) => {
      remember();
      const next = fn(cur.current);
      setNodes(next.nodes);
      setEdges(next.edges);
      setDirty(true);
    },
    [remember],
  );

  const undo = () => {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push({ nodes: cur.current.nodes, edges: cur.current.edges });
    setNodes(prev.nodes);
    setEdges(prev.edges);
    setDirty(true);
    bump((x) => x + 1);
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push({ nodes: cur.current.nodes, edges: cur.current.edges });
    setNodes(next.nodes);
    setEdges(next.edges);
    setDirty(true);
    bump((x) => x + 1);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const graph = useMemo(() => toGraph(nodes, edges), [nodes, edges]);
  const problems = useMemo(() => {
    const by: Record<string, string[]> = {};
    const general: string[] = [];
    for (const p of validateGraph(graph)) {
      if (p.nodeId) (by[p.nodeId] ??= []).push(p.message);
      else general.push(p.message);
    }
    return { by, general };
  }, [graph]);
  const problemCount = Object.values(problems.by).flat().length + problems.general.length;

  const onNodesChange = useCallback(
    (changes: NodeChange<RFNode>[]) => {
      if (readOnly) return;
      const structural = changes.some((c) => c.type === 'remove');
      if (structural) remember();
      setNodes((ns) => applyNodeChanges(changes, ns));
      if (
        changes.some((c) => c.type === 'remove' || (c.type === 'position' && c.dragging === false))
      )
        setDirty(true);
    },
    [readOnly, remember],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      if (readOnly) return;
      if (changes.some((c) => c.type === 'remove')) {
        remember();
        setDirty(true);
      }
      setEdges((es) => applyEdgeChanges(changes, es));
    },
    [readOnly, remember],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || c.source === c.target) return;
      const handle = c.sourceHandle ?? 'out';
      mutate((s) => ({
        nodes: s.nodes,
        // Cada saída leva a um único bloco: ligar de novo substitui a anterior.
        edges: [
          ...s.edges.filter((e) => !(e.source === c.source && e.sourceHandle === handle)),
          {
            id: edgeId(c.source!, handle),
            source: c.source!,
            sourceHandle: handle,
            target: c.target!,
          },
        ],
      }));
    },
    [mutate],
  );

  const place = useCallback(
    (item: PaletteItem, at?: { x: number; y: number }) => {
      if (!item.type || readOnly) return;
      const type = item.type;
      const pos =
        at ??
        rf.screenToFlowPosition({
          x: window.innerWidth / 2 - 100 + (nodes.length % 5) * 24,
          y: window.innerHeight / 2 - 60 + (nodes.length % 5) * 24,
        });
      const id = uid();
      mutate((s) => ({
        nodes: [
          ...s.nodes.map((n) => ({ ...n, selected: false })),
          { id, type, position: pos, data: defaultData(type), selected: true } as RFNode,
        ],
        edges: s.edges,
      }));
      setSelectedId(id);
      setPanel(true);
    },
    [mutate, nodes.length, readOnly, rf],
  );

  const patchNode = (id: string, patch: Record<string, unknown>) =>
    mutate((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== id) return n;
        const data = { ...n.data, ...patch };
        return { ...n, data };
      }),
      // Menos caminhos no Randomizer: remove as ligações das saídas que sumiram.
      edges: s.edges.filter((e) => {
        if (e.source !== id) return true;
        const node = s.nodes.find((n) => n.id === id)!;
        const next = { ...node.data, ...patch };
        return outputHandles(node.type as NodeType, next as { branches?: number }).includes(
          e.sourceHandle ?? 'out',
        );
      }),
    }));

  const removeNode = (id: string) => {
    mutate((s) => ({
      nodes: s.nodes.filter((n) => n.id !== id),
      edges: s.edges.filter((e) => e.source !== id && e.target !== id),
    }));
    setSelectedId(null);
  };

  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const order = useMemo(() => {
    try {
      return compileGraph(graph).map((i) => i.id);
    } catch {
      return [];
    }
  }, [graph]);
  const goTo = (id: string | undefined) => {
    if (!id) return;
    setSelectedId(id);
    setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === id })));
    const n = nodes.find((x) => x.id === id);
    if (n) rf.setCenter(n.position.x + 125, n.position.y + 40, { zoom: 1, duration: 300 });
  };
  const step = (d: number) => {
    const i = selectedId ? order.indexOf(selectedId) : -1;
    goTo(order[Math.min(order.length - 1, Math.max(0, i + d))]);
  };

  const payAccounts = (gw.data?.accounts ?? [])
    .filter((a) => a.status === 'ACTIVE')
    .map((a) => ({ id: a.id, label: `${a.gatewayName} · ${a.name}` }));
  const accountList = Array.isArray(accounts.data) ? accounts.data : (accounts.data?.items ?? []);
  const gotoTargets = nodes
    .filter((n) => !['start', 'note'].includes(n.type ?? ''))
    .map((n) => ({
      id: n.id,
      label: `${NODE_META[n.type as NodeType].label} · ${String(n.data.text ?? n.data.assetName ?? n.id).slice(0, 24)}`,
    }));

  const err = (save.error ?? status.error ?? del.error) as Error | null;
  const needsKeyword = !!err && /palavra-chave/i.test(err.message);
  useEffect(() => {
    if (needsKeyword) setSettings(true);
  }, [needsKeyword]);
  const serverProblems =
    err instanceof ApiError && Array.isArray(err.fields?.definition) ? err.fields.definition : [];

  const onSave = () =>
    save.mutate(
      {
        path: `/flows/${flow.id}`,
        method: 'PATCH',
        json: {
          name,
          description,
          triggerType: trigger,
          keywords: keywords
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean),
          accountId: accountId || null,
          definition: graph,
        },
      },
      { onSuccess: () => setDirty(false) },
    );

  const st = STATUS[flow.status];
  const ctx = useMemo(
    () => ({
      mode,
      problems: problems.by,
      stats: stats.data?.nodes ?? {},
      selectedId,
      readOnly,
    }),
    [mode, problems.by, stats.data, selectedId, readOnly],
  );

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-bg text-fg">
      {/* Barra superior */}
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2">
        <Link
          href="/fluxos"
          className="inline-flex items-center gap-1 rounded-md p-1.5 text-muted hover:bg-surface-2 hover:text-fg"
          aria-label="Voltar para Fluxos"
          onClick={(e) => {
            if (dirty && !confirm('Há alterações não salvas. Sair mesmo assim?'))
              e.preventDefault();
          }}
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <Input
          aria-label="Nome do fluxo"
          className="h-9 w-56 font-semibold"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setDirty(true);
          }}
        />
        <Badge tone={st.tone} dot>
          {st.label}
        </Badge>
        <div className="ml-2 flex items-center gap-1">
          <Button
            variant="ghost"
            aria-label="Desfazer"
            disabled={!past.current.length}
            onClick={undo}
          >
            <Undo2 className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            aria-label="Refazer"
            disabled={!future.current.length}
            onClick={redo}
          >
            <Redo2 className="h-4 w-4" />
          </Button>
        </div>
        <div className="mx-auto flex rounded-lg border border-border p-0.5 text-sm" role="tablist">
          {(
            [
              ['edit', 'Editar'],
              ['stats', 'Desempenho'],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              type="button"
              onClick={() => setMode(m)}
              className={cn(
                'rounded-md px-3 py-1',
                mode === m ? 'bg-accent text-black' : 'text-muted hover:text-fg',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {dirty && <span className="text-xs text-warning">Alterações não salvas</span>}
        {!dirty && problemCount > 0 && (
          <span className="text-xs text-danger">{problemCount} pendência(s)</span>
        )}
        <Button
          variant="ghost"
          aria-label="Configurações do fluxo"
          onClick={() => setSettings(true)}
        >
          <Settings className="h-4 w-4" />
        </Button>
        {flow.status === 'ACTIVE' ? (
          <Button
            variant="secondary"
            loading={status.isPending}
            onClick={() =>
              status.mutate({ path: `/flows/${flow.id}/status`, json: { status: 'PAUSED' } })
            }
          >
            <Pause className="h-4 w-4" /> Pausar
          </Button>
        ) : (
          <Button
            variant="secondary"
            loading={status.isPending}
            disabled={dirty}
            title={dirty ? 'Salve antes de ativar' : undefined}
            onClick={() =>
              status.mutate({ path: `/flows/${flow.id}/status`, json: { status: 'ACTIVE' } })
            }
          >
            <Play className="h-4 w-4" /> Ativar
          </Button>
        )}
        <Button loading={save.isPending} disabled={!dirty} onClick={onSave}>
          <Save className="h-4 w-4" /> Salvar
        </Button>
      </header>
      {(err || flow.legacy) && (
        <div className="space-y-2 p-2">
          {flow.legacy && (
            <Alert tone="warning">
              Este fluxo foi criado no editor antigo (lista de passos) e não pôde ser convertido.
              Monte-o de novo aqui; ao salvar, o formato antigo é substituído.
            </Alert>
          )}
          {err && (
            <Alert tone="danger">
              {err.message}
              {serverProblems.length > 1 && (
                <ul className="mt-1 list-disc pl-4">
                  {serverProblems.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
            </Alert>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Paleta */}
        <aside className="hidden w-60 shrink-0 overflow-auto border-r border-border bg-surface p-3 md:block">
          <h2 className="mb-3 text-sm font-semibold">Blocos Disponíveis</h2>
          {PALETTE.map((g) => (
            <section key={g.title} className="mb-4">
              <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-subtle">
                {g.title}
              </h3>
              <ul className="space-y-1">
                {g.items.map((it) => {
                  const Icon = it.icon;
                  const off = !it.type || readOnly;
                  return (
                    <li key={it.key}>
                      <button
                        type="button"
                        disabled={off}
                        title={it.hint}
                        draggable={!off}
                        onDragStart={(e) => {
                          e.dataTransfer.setData('application/x-flow-block', it.key);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onClick={() => place(it)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg border border-border bg-bg-soft px-2.5 py-2 text-left text-sm',
                          off
                            ? 'cursor-not-allowed opacity-45'
                            : 'hover:border-accent hover:bg-surface-2',
                        )}
                      >
                        <Icon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                        <span className="flex-1 truncate">{it.label}</span>
                        {!it.type && <span className="text-[10px] text-subtle">Em breve</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </aside>

        {/* Canvas */}
        <main
          className="relative min-w-0 flex-1"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('application/x-flow-block')) e.preventDefault();
          }}
          onDrop={(e) => {
            const key = e.dataTransfer.getData('application/x-flow-block');
            const item = PALETTE.flatMap((g) => g.items).find((i) => i.key === key);
            if (!item) return;
            e.preventDefault();
            place(item, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          }}
        >
          <CanvasContext.Provider value={ctx}>
            <ReactFlow<RFNode>
              colorMode="dark"
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              defaultEdgeOptions={edgeDefaults}
              connectionLineType={ConnectionLineType.SmoothStep}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onNodeDragStart={() => !readOnly && remember()}
              onSelectionChange={({ nodes: sel }) => setSelectedId(sel[0]?.id ?? null)}
              onPaneClick={() => setSelectedId(null)}
              nodesDraggable={!readOnly}
              nodesConnectable={!readOnly}
              elementsSelectable
              deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
              fitView
              fitViewOptions={{ maxZoom: 1, padding: 0.3 }}
              minZoom={0.2}
              maxZoom={1.8}
              proOptions={{ hideAttribution: true }}
            >
              <Background variant={BackgroundVariant.Dots} gap={22} size={1.4} />
              <Controls position="bottom-left" showInteractive={false} />
              <MiniMap
                position="bottom-right"
                pannable
                zoomable
                className="!bg-surface"
                nodeColor={(n) => (n.type === 'start' ? '#10b981' : '#2e3b48')}
              />
            </ReactFlow>
          </CanvasContext.Provider>

          {/* Navegação inferior */}
          <nav className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-border bg-surface/95 px-2 py-1 text-sm shadow-card">
              <Button variant="ghost" onClick={() => step(-1)}>
                <ChevronLeft className="h-4 w-4" /> Anterior
              </Button>
              <Button variant="ghost" onClick={() => goTo('start')}>
                <Home className="h-4 w-4" /> Início
              </Button>
              <Button variant="ghost" onClick={() => setPanel((p) => !p)}>
                <PanelRight className="h-4 w-4" /> Detalhes
              </Button>
              <Button variant="ghost" onClick={() => step(1)}>
                Próximo <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </nav>
          {mode === 'stats' && (
            <div className="absolute left-3 top-3 rounded-lg border border-border bg-surface/95 px-3 py-2 text-xs">
              <p className="font-semibold">Desempenho</p>
              <p className="text-muted">
                {Object.entries(stats.data?.runs ?? {})
                  .map(([k, v]) => `${v} ${RUN_LABEL[k] ?? k}`)
                  .join(' · ') || 'Nenhuma execução ainda.'}
              </p>
            </div>
          )}
        </main>

        {panel && selected && (
          <Inspector
            key={selected.id}
            id={selected.id}
            type={selected.type as NodeType}
            data={selected.data}
            problems={problems.by[selected.id] ?? []}
            accounts={payAccounts}
            gotoTargets={gotoTargets}
            readOnly={readOnly}
            onChange={(p) => patchNode(selected.id, p)}
            onDelete={() => removeNode(selected.id)}
            onClose={() => setPanel(false)}
          />
        )}
      </div>

      <Modal
        open={settings}
        onOpenChange={setSettings}
        title="Configurações do fluxo"
        footer={<Button onClick={() => setSettings(false)}>Pronto</Button>}
      >
        <div className="space-y-4 p-5">
          <Field label="Quando o fluxo começa" htmlFor="f-trigger">
            <Select
              id="f-trigger"
              value={trigger}
              onChange={(e) => {
                setTrigger(e.target.value as FlowDTO['triggerType']);
                setDirty(true);
              }}
            >
              <option value="ANY">Qualquer mensagem recebida</option>
              <option value="KEYWORD">Só com palavra-chave</option>
            </Select>
          </Field>
          {trigger === 'ANY' && (
            <p className="rounded-lg bg-accent-soft px-3 py-2 text-xs text-fg">
              Qualquer mensagem (texto, áudio, imagem…) de quem não está em outro fluxo inicia este.
              O mesmo contato só reinicia depois de 24 h. Se houver fluxo por palavra-chave que
              combine, ele vence.
            </p>
          )}
          {trigger === 'KEYWORD' && (
            <Field
              label="Palavras-chave que iniciam o fluxo (separe por vírgula)"
              htmlFor="f-kw"
              hint="Obrigatório para ativar: quando o contato escrever uma delas, o fluxo começa. Ex.: quero o curso, informações."
            >
              <Input
                id="f-kw"
                value={keywords}
                onChange={(e) => {
                  setKeywords(e.target.value);
                  setDirty(true);
                }}
              />
            </Field>
          )}
          <Field label="Instância" htmlFor="f-acc" hint="Em qual WhatsApp o fluxo vale.">
            <Select
              id="f-acc"
              value={accountId}
              onChange={(e) => {
                setAccountId(e.target.value);
                setDirty(true);
              }}
            >
              <option value="">Todas as instâncias</option>
              {accountList.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Descrição (opcional)" htmlFor="f-desc">
            <Textarea
              id="f-desc"
              rows={2}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setDirty(true);
              }}
            />
          </Field>
          <Button
            variant="ghost"
            className="text-danger"
            onClick={() => {
              if (confirm('Excluir este fluxo? Só é possível se nunca foi executado.'))
                del.mutate(
                  { path: `/flows/${flow.id}`, method: 'DELETE' },
                  { onSuccess: () => router.push('/fluxos') },
                );
            }}
          >
            <Trash2 className="h-4 w-4" /> Excluir fluxo
          </Button>
        </div>
      </Modal>
    </div>
  );
}

const RUN_LABEL: Record<string, string> = {
  RUNNING: 'em andamento',
  WAITING: 'aguardando',
  COMPLETED: 'concluída(s)',
  FAILED: 'com erro',
  CANCELED: 'cancelada(s)',
};

export function FlowEditor({ flow }: { flow: FlowDTO }) {
  // Portal: o editor ocupa a tela toda, fora do layout (e das animações) do painel.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return createPortal(
    <ReactFlowProvider>
      <Canvas flow={flow} />
    </ReactFlowProvider>,
    document.body,
  );
}
