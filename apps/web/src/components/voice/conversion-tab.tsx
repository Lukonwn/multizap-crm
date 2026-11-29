'use client';
import { Info } from 'lucide-react';
import { Alert, Card, Spinner } from '@multizap/ui';
import { useVoiceModels } from '@/lib/voice';

/**
 * Conversão de voz (gravação → voz cadastrada). Só funciona com um provedor de voz para voz de
 * verdade; a OpenRouter não oferece isso, então a tela diz isso claramente em vez de simular.
 */
export function ConversionTab() {
  const models = useVoiceModels();
  if (models.isLoading)
    return (
      <div className="grid h-32 place-items-center">
        <Spinner />
      </div>
    );
  const c = models.data?.conversion;
  return (
    <div className="space-y-4">
      <Alert tone="info">
        <span className="flex items-start gap-2">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            <strong>Conversão indisponível no momento.</strong> {c?.reason}
          </span>
        </span>
      </Alert>
      <Card className="space-y-3 p-4 text-sm">
        <p className="font-semibold">Como vai funcionar quando houver um provedor compatível</p>
        <ul className="list-disc space-y-1 pl-5 text-muted">
          <li>
            <strong className="text-fg">Preservar interpretação:</strong> você grava ou envia uma
            fala e ela é refeita com a voz escolhida, mantendo emoção, entonação, ritmo e pausas.
          </li>
          <li>
            <strong className="text-fg">Interpretação orientada pela gravação:</strong> a sua
            gravação serve de guia de interpretação e o conteúdo sai com a voz cadastrada.
          </li>
        </ul>
        <p className="text-xs text-subtle">
          A integração fica isolada em um adaptador, sem mexer na geração de fala. Transcrever e
          depois falar com TTS não preserva a interpretação original, por isso não é oferecido como
          conversão.
        </p>
      </Card>
    </div>
  );
}
