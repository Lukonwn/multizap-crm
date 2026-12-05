'use client';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  PaymentAccountDTO,
  PaymentGatewaySummaryDTO,
  PaymentSummaryDTO,
  PaymentTransactionDTO,
} from '@multizap/shared';
import { api } from './api';
import { toQueryString } from './contacts';

export const payKeys = {
  all: ['payments'] as const,
  gateways: ['payments', 'gateways'] as const,
  list: (q: object) => ['payments', 'list', q] as const,
  summary: (q: object) => ['payments', 'summary', q] as const,
  detail: (id: string) => ['payments', 'detail', id] as const,
  setting: (t: string, id: string) => ['payments', 'setting', t, id] as const,
};

export interface GatewaysResponse {
  gateways: PaymentGatewaySummaryDTO[];
  accounts: PaymentAccountDTO[];
  providers: { code: string; name: string; available: boolean }[];
  webhookBaseUrl: string;
}

export interface TxFilters {
  status?: string;
  gatewayId?: string;
  accountId?: string;
  q?: string;
  from?: string;
  to?: string;
}

export interface TxDetail {
  transaction: PaymentTransactionDTO;
  qrDataUrl: string | null;
  events: { id: string; type: string; details: Record<string, unknown>; createdAt: string }[];
  webhooks: {
    id: string;
    eventType: string;
    validation: string;
    processing: string;
    error: string | null;
    receivedAt: string;
  }[];
}

export const useGateways = () =>
  useQuery({
    queryKey: payKeys.gateways,
    queryFn: () => api<GatewaysResponse>('/payments/gateways'),
  });

export const useTransactions = (f: TxFilters) =>
  useQuery({
    queryKey: payKeys.list(f),
    queryFn: () =>
      api<{ items: PaymentTransactionDTO[]; nextCursor: string | null }>(
        `/payments/transactions?${toQueryString({ ...f, limit: 100 })}`,
      ),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });

export const usePaymentSummary = (f: TxFilters) =>
  useQuery({
    queryKey: payKeys.summary(f),
    queryFn: () =>
      api<PaymentSummaryDTO>(
        `/payments/summary?${toQueryString({ gatewayId: f.gatewayId, accountId: f.accountId, from: f.from, to: f.to })}`,
      ),
    refetchInterval: 15_000,
  });

export const useTransaction = (id: string | null) =>
  useQuery({
    queryKey: payKeys.detail(id ?? ''),
    queryFn: () => api<TxDetail>(`/payments/transactions/${id}`),
    enabled: !!id,
    refetchInterval: 10_000,
  });

export function usePaymentMutation<T = unknown>() {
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
    onSuccess: () => qc.invalidateQueries({ queryKey: payKeys.all }),
  });
}
