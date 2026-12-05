import {
  AlarmClock,
  Clapperboard,
  Clock,
  CornerDownRight,
  CreditCard,
  FileText,
  Gift,
  Image as ImageIcon,
  Keyboard,
  MapPin,
  MessageSquareText,
  MousePointerClick,
  Mic,
  PackageCheck,
  Play,
  Shuffle,
  StickyNote,
  TrendingDown,
  TrendingUp,
  Type,
  Users,
  Video,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { NodeType } from '@multizap/shared';

export interface PaletteItem {
  /** Tipo executável; null = ainda não disponível. */
  type: NodeType | null;
  key: string;
  label: string;
  icon: LucideIcon;
  hint: string;
  isNew?: boolean;
}

export interface PaletteGroup {
  title: string;
  items: PaletteItem[];
}

const soon = (key: string, label: string, icon: LucideIcon, hint: string): PaletteItem => ({
  type: null,
  key,
  label,
  icon,
  hint,
});

/** Blocos disponíveis, na ordem do menu. Os sem tipo ainda não têm execução e aparecem desativados. */
export const PALETTE: PaletteGroup[] = [
  {
    title: 'Comunicação',
    items: [
      {
        type: 'text',
        key: 'text',
        label: 'Texto',
        icon: Type,
        hint: 'Envia uma mensagem de texto.',
      },
      {
        type: 'image',
        key: 'image',
        label: 'Imagem',
        icon: ImageIcon,
        hint: 'Envia uma imagem da biblioteca.',
      },
      {
        type: 'video',
        key: 'video',
        label: 'Vídeo',
        icon: Video,
        hint: 'Envia um vídeo da biblioteca.',
      },
      {
        type: 'audio',
        key: 'audio',
        label: 'Áudio',
        icon: Mic,
        hint: 'Envia um áudio da biblioteca.',
      },
      {
        type: 'document',
        key: 'document',
        label: 'Arquivo',
        icon: FileText,
        hint: 'Envia um arquivo da biblioteca.',
      },
      soon('videonote', 'Vídeo Nota', Clapperboard, 'Ainda não disponível.'),
      {
        type: 'typing',
        key: 'typing',
        label: 'Digitando...',
        icon: Keyboard,
        hint: 'Mostra “digitando…” por alguns segundos.',
      },
      soon('buttons', 'Botões', MousePointerClick, 'Ainda não disponível.'),
      {
        type: 'ask',
        key: 'ask',
        label: 'Input do Usuário',
        icon: MessageSquareText,
        hint: 'Pergunta e guarda a resposta numa variável.',
      },
      soon('location', 'Localização', MapPin, 'Ainda não disponível.'),
    ],
  },
  {
    title: 'Lógica & Fluxo',
    items: [
      {
        type: 'delay',
        key: 'delay',
        label: 'Atraso',
        icon: Clock,
        hint: 'Espera um tempo antes de continuar.',
      },
      soon('smartdelay', 'Smart Delay', AlarmClock, 'Ainda não disponível.'),
      soon('trigger', 'Gatilho', Zap, 'O gatilho é configurado em Configurações do fluxo.'),
      {
        type: 'randomizer',
        key: 'randomizer',
        label: 'Randomizer',
        icon: Shuffle,
        hint: 'Sorteia um caminho (teste A/B).',
      },
      {
        type: 'goto',
        key: 'goto',
        label: 'Go To',
        icon: CornerDownRight,
        hint: 'Pula para outro bloco.',
      },
    ],
  },
  {
    title: 'Pagamento',
    items: [
      {
        type: 'payment',
        key: 'payment',
        label: 'Gerar pagamento',
        icon: CreditCard,
        hint: 'Cobra via PIX e espera o pagamento.',
      },
      soon('orderbump', 'Order Bump', Gift, 'Ainda não disponível.'),
    ],
  },
  {
    title: 'Sequências',
    items: [
      soon('upsell', 'Upsell', TrendingUp, 'Ainda não disponível.'),
      soon('downsell', 'Downsell', TrendingDown, 'Ainda não disponível.'),
    ],
  },
  {
    title: 'Entrega',
    items: [
      soon('tempgroup', 'Grupo Temporário', Users, 'Ainda não disponível.'),
      {
        type: 'delivery',
        key: 'delivery',
        label: 'Entrega',
        icon: PackageCheck,
        hint: 'Libera o conteúdo (só depois de “Pago”).',
      },
    ],
  },
  {
    title: 'Outros',
    items: [
      {
        type: 'note',
        key: 'note',
        label: 'Nota/Comentário',
        icon: StickyNote,
        hint: 'Anotação para você; não executa nada.',
      },
    ],
  },
];

export const NODE_META: Record<NodeType, { label: string; icon: LucideIcon; tone: string }> = {
  start: { label: 'Início', icon: Play, tone: 'emerald' },
  text: { label: 'Texto', icon: Type, tone: 'sky' },
  image: { label: 'Imagem', icon: ImageIcon, tone: 'sky' },
  video: { label: 'Vídeo', icon: Video, tone: 'sky' },
  audio: { label: 'Áudio', icon: Mic, tone: 'sky' },
  document: { label: 'Arquivo', icon: FileText, tone: 'sky' },
  typing: { label: 'Digitando...', icon: Keyboard, tone: 'sky' },
  ask: { label: 'Input do Usuário', icon: MessageSquareText, tone: 'sky' },
  delay: { label: 'Atraso', icon: Clock, tone: 'amber' },
  randomizer: { label: 'Randomizer', icon: Shuffle, tone: 'amber' },
  goto: { label: 'Go To', icon: CornerDownRight, tone: 'amber' },
  payment: { label: 'Gerar pagamento', icon: CreditCard, tone: 'emerald' },
  delivery: { label: 'Entrega', icon: PackageCheck, tone: 'violet' },
  note: { label: 'Nota', icon: StickyNote, tone: 'neutral' },
};

/** Valores iniciais de cada bloco novo (válidos para o que o editor permite configurar depois). */
export function defaultData(type: NodeType): Record<string, unknown> {
  switch (type) {
    case 'text':
      return { text: '' };
    case 'image':
    case 'video':
    case 'audio':
    case 'document':
      return { caption: '' };
    case 'typing':
      return { seconds: 3 };
    case 'ask':
      return { text: '', saveAs: 'resposta' };
    case 'delay':
      return { seconds: 60 };
    case 'randomizer':
      return { branches: 2 };
    case 'goto':
      return { targetId: '' };
    case 'payment':
      return {
        amountCents: 0,
        selection: { mode: 'AUTOMATIC' },
        includeQr: true,
        includeCode: true,
        timeoutSeconds: 3600,
      };
    case 'delivery':
      return { contentKey: 'conteudo', text: '' };
    case 'note':
      return { text: '' };
    default:
      return {};
  }
}
