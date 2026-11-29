'use client';
import { useState } from 'react';
import { Segmented } from '@multizap/ui';
import { CostsTab } from '@/components/voice/costs-tab';
import { ConversionTab } from '@/components/voice/conversion-tab';
import { GeneratorTab } from '@/components/voice/generator-tab';
import { LibraryTab } from '@/components/voice/library-tab';
import { VoicesTab } from '@/components/voice/voices-tab';

type Tab = 'vozes' | 'gerador' | 'audios' | 'conversao' | 'custos';

export default function VoiceLabPage() {
  const [tab, setTab] = useState<Tab>('vozes');
  const [profileId, setProfileId] = useState<string | null>(null);
  return (
    <div className="space-y-5">
      <Segmented<Tab>
        value={tab}
        onChange={setTab}
        options={[
          { value: 'vozes', label: 'Vozes' },
          { value: 'gerador', label: 'Gerador de áudio' },
          { value: 'audios', label: 'Biblioteca de áudios' },
          { value: 'conversao', label: 'Conversão de voz' },
          { value: 'custos', label: 'Custos' },
        ]}
      />
      {tab === 'vozes' && (
        <VoicesTab
          onGenerate={(id) => {
            setProfileId(id);
            setTab('gerador');
          }}
        />
      )}
      {tab === 'gerador' && (
        <GeneratorTab initialProfileId={profileId} onOpenLibrary={() => setTab('audios')} />
      )}
      {tab === 'audios' && <LibraryTab />}
      {tab === 'conversao' && <ConversionTab />}
      {tab === 'custos' && <CostsTab />}
    </div>
  );
}
