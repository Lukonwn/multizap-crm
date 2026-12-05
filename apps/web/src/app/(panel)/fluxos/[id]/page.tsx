'use client';
import { useParams } from 'next/navigation';
import { Alert, Spinner } from '@multizap/ui';
import { useFlow } from '@/lib/flows';
import { FlowEditor } from '@/components/flows/canvas/editor';

export default function FlowEditorPage() {
  const { id } = useParams<{ id: string }>();
  const q = useFlow(id);
  if (q.isLoading) return <Spinner />;
  const flow = q.data?.flow;
  if (!flow) return <Alert tone="danger">Fluxo não encontrado.</Alert>;
  // key: ao ativar/pausar o servidor devolve nova versão e o editor recarrega com o estado salvo.
  return <FlowEditor key={`${flow.id}:${flow.version}`} flow={flow} />;
}
