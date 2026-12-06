'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { toQueryString } from './contacts';

export type OfferStatus =
  'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'BLOCKED' | 'NEEDS_LINK' | 'EXPIRED';
export type PostStatus = 'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'CANCELED' | 'MANUAL';

export interface RadarSettingsDTO {
  paused: boolean;
  minIntervalMinutes: number;
  maxPerHour: number;
  maxPerDay: number;
  allowedStartMin: number;
  allowedEndMin: number;
  timezone: string;
  maxAttempts: number;
  retryDelayMinutes: number;
  maxDataAgeMinutes: number;
  dedupeDays: number;
  messageTemplate: string;
}

export interface RadarDashboard {
  paused: boolean;
  totals: {
    products: number;
    offersFound: number;
    approved: number;
    pendingReview: number;
    discarded: number;
    needsLink: number;
    published: number;
    pending: number;
    failed: number;
    groupsActive: number;
    channelsActive: number;
  };
  limits: {
    dailyUsed: number;
    dailyMax: number;
    lastHour: number;
    hourMax: number;
    minIntervalMinutes: number;
  };
  series: { day: string; count: number }[];
  perNiche: { id: string; name: string; color: string; published: number }[];
  upcoming: {
    id: string;
    status: PostStatus;
    scheduledFor: string;
    waitingReason: string | null;
    destination: string;
    destinationKind: 'GROUP' | 'CHANNEL';
    product: string;
    niche: string;
    nicheColor: string;
  }[];
  results: { available: boolean; note: string };
}

export interface RadarNicheDTO {
  id: string;
  name: string;
  slug: string;
  color: string;
  keywords: string[];
  excludeKeywords: string[];
  requireKeywordMatch: boolean;
  categories: string[];
  allowedConditions: string[];
  blockedSellers: string[];
  minDiscountPct: number;
  minPriceCents: number | null;
  maxPriceCents: number | null;
  maxSelected: number | null;
  autoApprove: boolean;
  messageTemplate: string | null;
  minIntervalMinutes: number | null;
  maxPerHour: number | null;
  maxPerDay: number | null;
  enabled: boolean;
  paused: boolean;
  offers: Record<string, number>;
  destinations: Record<string, number>;
}

export interface RadarDestinationDTO {
  id: string;
  nicheId: string;
  nicheName: string;
  nicheColor: string;
  kind: 'GROUP' | 'CHANNEL';
  accountId: string;
  accountName: string;
  accountConnected: boolean;
  name: string;
  jid: string | null;
  resolved: boolean;
  enabled: boolean;
  paused: boolean;
  verified: boolean;
  lastError: string | null;
  minIntervalMinutes: number | null;
  maxPerHour: number | null;
  maxPerDay: number | null;
}

export interface RadarOfferDTO {
  id: string;
  nicheId: string;
  nicheName: string;
  nicheColor: string;
  status: OfferStatus;
  discountPct: number | null;
  priceCents: number | null;
  previousPriceCents: number | null;
  reasons: { code: string; message: string }[];
  messageOverride: string | null;
  createdAt: string;
  product: {
    id: string;
    title: string;
    imageUrl: string | null;
    url: string;
    category: string | null;
    sellerName: string | null;
    condition: string | null;
    source: string;
    fetchedAt: string;
    affiliateUrl: string | null;
  };
  posts: {
    id: string;
    destinationId: string;
    destinationName: string;
    kind: 'GROUP' | 'CHANNEL';
    status: PostStatus;
    scheduledFor: string;
    sentAt: string | null;
    attempts: number;
    error: string | null;
    waitingReason: string | null;
    messageText: string | null;
  }[];
}

export interface RadarPostDTO {
  id: string;
  offerId: string;
  status: PostStatus;
  destination: string;
  kind: 'GROUP' | 'CHANNEL';
  product: string;
  imageUrl: string | null;
  niche: string;
  nicheColor: string;
  scheduledFor: string;
  sentAt: string | null;
  attempts: number;
  error: string | null;
  waitingReason: string | null;
  messageText?: string | null;
}

export interface RadarEventDTO {
  id: string;
  kind: string;
  message: string;
  nicheId: string | null;
  offerId: string | null;
  postId: string | null;
  createdAt: string;
}

export interface RadarSourceDTO {
  id: string;
  ready: boolean;
  reason?: string;
}

export const radarKeys = { all: ['radar'] as const };
const key = (...p: unknown[]) => ['radar', ...p];

export const useRadarDashboard = () =>
  useQuery({
    queryKey: key('dashboard'),
    queryFn: () => api<RadarDashboard>('/radar/dashboard'),
    refetchInterval: 10_000,
  });
export const useRadarSettings = () =>
  useQuery({
    queryKey: key('settings'),
    queryFn: () => api<{ settings: RadarSettingsDTO }>('/radar/settings'),
  });
export const useRadarSources = () =>
  useQuery({
    queryKey: key('sources'),
    queryFn: () => api<{ items: RadarSourceDTO[] }>('/radar/sources'),
  });
export const useRadarNiches = () =>
  useQuery({
    queryKey: key('niches'),
    queryFn: () => api<{ items: RadarNicheDTO[] }>('/radar/niches'),
  });
export const useRadarDestinations = () =>
  useQuery({
    queryKey: key('destinations'),
    queryFn: () => api<{ items: RadarDestinationDTO[] }>('/radar/destinations'),
    refetchInterval: 15_000,
  });
export const useRadarGroups = (accountId: string) =>
  useQuery({
    queryKey: key('groups', accountId),
    queryFn: () =>
      api<{
        items: { jid: string; name: string; participants: number | null; used: boolean }[];
      }>(`/radar/groups?accountId=${accountId}`),
    enabled: !!accountId,
  });
export const useRadarOffers = (q: Record<string, string | number | undefined>) =>
  useQuery({
    queryKey: key('offers', q),
    queryFn: () =>
      api<{ total: number; pageSize: number; items: RadarOfferDTO[] }>(
        `/radar/offers?${toQueryString(q)}`,
      ),
    refetchInterval: 15_000,
  });
export interface RadarBankItem {
  id: string;
  nicheId: string;
  nicheName: string;
  nicheColor: string;
  title: string;
  imageUrl: string | null;
  url: string;
  category: string | null;
  priceCents: number | null;
  previousPriceCents: number | null;
  priceCheckedAt: string;
  affiliateUrl: string | null;
  publishedCount: number;
  lastPublishedAt: string | null;
  lastDestinations: string[];
  currentOffer: {
    id: string;
    status: OfferStatus;
    reasons: { code: string; message: string }[];
  } | null;
}
export const useRadarBank = (q: Record<string, string | number | undefined>) =>
  useQuery({
    queryKey: key('bank', q),
    queryFn: () =>
      api<{ total: number; pageSize: number; items: RadarBankItem[] }>(
        `/radar/bank?${toQueryString(q)}`,
      ),
  });

export const useRadarPosts = (status?: string) =>
  useQuery({
    queryKey: key('posts', status),
    queryFn: () => api<{ items: RadarPostDTO[] }>(`/radar/posts?${toQueryString({ status })}`),
    refetchInterval: 8_000,
  });
export const useRadarHistory = (q: { nicheId?: string; kind?: string }) =>
  useQuery({
    queryKey: key('history', q),
    queryFn: () =>
      api<{ items: RadarEventDTO[] }>(`/radar/history?${toQueryString({ ...q, limit: 100 })}`),
    refetchInterval: 15_000,
  });

export function useRadarMutation<T = unknown>() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      path,
      method = 'POST',
      json,
    }: {
      path: string;
      method?: string;
      json?: unknown;
    }) => api<T>(path, { method, ...(json !== undefined && { json }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: radarKeys.all }),
  });
}

export const brl = (cents: number | null) =>
  cents === null
    ? '—'
    : (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const minToHHMM = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const hhmmToMin = (v: string) => {
  const [h = '0', m = '0'] = v.split(':');
  return Number(h) * 60 + Number(m);
};
