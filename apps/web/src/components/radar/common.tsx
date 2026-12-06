'use client';
import { Badge, type Tone } from '@multizap/ui';
import type { OfferStatus, PostStatus } from '@/lib/radar';

export const OFFER_LABEL: Record<OfferStatus, { label: string; tone: Tone }> = {
  PENDING_REVIEW: { label: 'Aguardando aprovação', tone: 'warning' },
  APPROVED: { label: 'Aprovada', tone: 'success' },
  REJECTED: { label: 'Rejeitada', tone: 'neutral' },
  BLOCKED: { label: 'Bloqueada (dados insuficientes)', tone: 'danger' },
  NEEDS_LINK: { label: 'Aguardando link de afiliado', tone: 'info' },
  EXPIRED: { label: 'Expirada', tone: 'neutral' },
};
export const POST_LABEL: Record<PostStatus, { label: string; tone: Tone }> = {
  QUEUED: { label: 'Na fila', tone: 'info' },
  SENDING: { label: 'Enviando', tone: 'warning' },
  SENT: { label: 'Publicada', tone: 'success' },
  FAILED: { label: 'Falhou', tone: 'danger' },
  CANCELED: { label: 'Cancelada', tone: 'neutral' },
  MANUAL: { label: 'Publicação manual', tone: 'warning' },
};

export const OfferBadge = ({ s }: { s: OfferStatus }) => (
  <Badge tone={OFFER_LABEL[s].tone} dot>
    {OFFER_LABEL[s].label}
  </Badge>
);
export const PostBadge = ({ s }: { s: PostStatus }) => (
  <Badge tone={POST_LABEL[s].tone} dot>
    {POST_LABEL[s].label}
  </Badge>
);
export const KindLabel = { GROUP: 'Grupo', CHANNEL: 'Canal' } as const;

export function NicheDot({ color, name }: { color: string; name: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted">
      <span
        className="h-2.5 w-2.5 rounded-full"
        style={{ background: color, boxShadow: `0 0 8px ${color}` }}
        aria-hidden
      />
      {name}
    </span>
  );
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'Erro inesperado.');
