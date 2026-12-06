'use client';
import { useState } from 'react';
import { PageHeader, Segmented } from '@multizap/ui';
import { RadarDashboardTab } from '@/components/radar/dashboard-tab';
import { RadarOffersTab } from '@/components/radar/offers-tab';
import { RadarBankTab } from '@/components/radar/bank-tab';
import { RadarNichesTab } from '@/components/radar/niches-tab';
import { RadarDestinationsTab } from '@/components/radar/destinations-tab';
import { RadarLimitsTab } from '@/components/radar/limits-tab';
import { RadarHistoryTab } from '@/components/radar/history-tab';

const TABS = [
  { value: 'dashboard', label: 'Painel' },
  { value: 'ofertas', label: 'Ofertas' },
  { value: 'banco', label: 'Banco' },
  { value: 'nichos', label: 'Nichos' },
  { value: 'destinos', label: 'Destinos' },
  { value: 'limites', label: 'Limites' },
  { value: 'historico', label: 'Histórico' },
] as const;
type Tab = (typeof TABS)[number]['value'];

export default function RadarPage() {
  const [tab, setTab] = useState<Tab>('dashboard');
  return (
    <>
      <PageHeader
        title="Radar de Ofertas"
        description="Encontre, valide e publique ofertas nos seus grupos e canais do WhatsApp, respeitando seus limites."
      />
      <div className="mb-5 overflow-x-auto">
        <Segmented value={tab} onChange={setTab} options={[...TABS]} />
      </div>
      {tab === 'dashboard' && <RadarDashboardTab onGo={setTab} />}
      {tab === 'ofertas' && <RadarOffersTab />}
      {tab === 'banco' && <RadarBankTab />}
      {tab === 'nichos' && <RadarNichesTab />}
      {tab === 'destinos' && <RadarDestinationsTab />}
      {tab === 'limites' && <RadarLimitsTab />}
      {tab === 'historico' && <RadarHistoryTab />}
    </>
  );
}
