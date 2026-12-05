import { PageHeader } from '@multizap/ui';

export default function FlowsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <PageHeader
        title="Fluxos"
        description="Automações de conversa: palavra-chave, perguntas, cobrança PIX e entrega só depois do pagamento."
      />
      {children}
    </>
  );
}
