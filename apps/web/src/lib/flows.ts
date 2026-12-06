'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FlowGraph, Problem } from '@multizap/shared';
import { api } from './api';
import { toQueryString } from './contacts';

export interface FlowDTO {
  id: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED';
  triggerType: 'KEYWORD' | 'MANUAL' | 'ANY';
  keywords: string[];
  accountId: string | null;
  definition: FlowGraph;
  legacy: boolean;
  problems: Problem[];
  version: number;
  updatedAt: string;
  runs?: Record<string, number>;
}

export interface FlowRunDTO {
  id: string;
  flowId: string;
  flowName: string;
  conversationId: string;
  contact: string | null;
  status: 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
  waitKind: string | null;
  waitUntil: string | null;
  error: string | null;
  startedBy: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface FlowRunDetail {
  run: {
    id: string;
    flowName: string;
    status: FlowRunDTO['status'];
    waitKind: string | null;
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
    variables: Record<string, string | number | null>;
    transactionId: string | null;
  };
  steps: {
    id: string;
    pc: number;
    type: string;
    outcome: string;
    details: unknown;
    createdAt: string;
  }[];
}

export const flowKeys = {
  all: ['flows'] as const,
  list: ['flows', 'list'] as const,
  one: (id: string) => ['flows', 'one', id] as const,
  runs: (q: object) => ['flows', 'runs', q] as const,
  run: (id: string) => ['flows', 'run', id] as const,
  stats: (id: string) => ['flows', 'stats', id] as const,
};

export const useFlows = () =>
  useQuery({
    queryKey: flowKeys.list,
    queryFn: () => api<{ items: FlowDTO[] }>('/flows'),
  });

export const useFlow = (id: string) =>
  useQuery({
    queryKey: flowKeys.one(id),
    queryFn: () => api<{ flow: FlowDTO }>(`/flows/${id}`),
  });

export const useFlowRuns = (q: { flowId?: string; status?: string }) =>
  useQuery({
    queryKey: flowKeys.runs(q),
    queryFn: () => api<{ items: FlowRunDTO[] }>(`/flow-runs?${toQueryString({ ...q, limit: 50 })}`),
    refetchInterval: 8_000,
  });

export const useFlowRun = (id: string | null) =>
  useQuery({
    queryKey: flowKeys.run(id ?? ''),
    queryFn: () => api<FlowRunDetail>(`/flow-runs/${id}`),
    enabled: !!id,
    refetchInterval: 6_000,
  });

export function useFlowMutation<T = unknown>() {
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
    onSuccess: () => qc.invalidateQueries({ queryKey: flowKeys.all }),
  });
}

export interface FlowStats {
  runs: Record<string, number>;
  nodes: Record<string, { reached: number; waiting: number; errors: number }>;
}

export const useFlowStats = (id: string, enabled: boolean) =>
  useQuery({
    queryKey: flowKeys.stats(id),
    queryFn: () => api<FlowStats>(`/flows/${id}/stats`),
    enabled,
    refetchInterval: 10_000,
  });
