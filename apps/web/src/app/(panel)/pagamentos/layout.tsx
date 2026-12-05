import { PageHeader } from '@multizap/ui';
import { PaymentsTabs } from '@/components/payments/payments-tabs';

export default function PaymentsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <PageHeader
        title="Pagamentos"
        description="Cobranças por PIX, gateways de pagamento e o histórico de transações."
      />
      <PaymentsTabs />
      {children}
    </>
  );
}
