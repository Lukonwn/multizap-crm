'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  VoiceGenerationDTO,
  VoiceModelsDTO,
  VoiceProfileDTO,
  MediaUploadDTO,
} from '@multizap/shared';
import { api } from './api';
import { toQueryString } from './contacts';

export const voiceKeys = {
  models: ['voice', 'models'] as const,
  profiles: ['voice', 'profiles'] as const,
  generations: (q: string) => ['voice', 'generations', q] as const,
  generation: (id: string) => ['voice', 'generation', id] as const,
  costs: (days: number) => ['voice', 'costs', days] as const,
};

export function useVoiceModels() {
  return useQuery({
    queryKey: voiceKeys.models,
    queryFn: () => api<VoiceModelsDTO>('/voice/models'),
    staleTime: 5 * 60_000,
  });
}

export function useVoiceProfiles() {
  return useQuery({
    queryKey: voiceKeys.profiles,
    queryFn: () => api<{ items: VoiceProfileDTO[]; authorizationText: string }>('/voice/profiles'),
  });
}

export interface GenerationList {
  items: VoiceGenerationDTO[];
  total: number;
  page: number;
  pageSize: number;
}

/** Lista as gerações; recarrega sozinha enquanto houver áudio na fila ou sendo gerado. */
export function useVoiceGenerations(params: Record<string, string | number | undefined> = {}) {
  const q = toQueryString(params);
  return useQuery({
    queryKey: voiceKeys.generations(q),
    queryFn: () => api<GenerationList>(`/voice/generations?${q}`),
    refetchInterval: (query) =>
      query.state.data?.items.some((g) => g.status === 'QUEUED' || g.status === 'PROCESSING')
        ? 2000
        : false,
  });
}

export function useVoiceGeneration(id: string | null) {
  return useQuery({
    queryKey: voiceKeys.generation(id ?? ''),
    enabled: !!id,
    queryFn: () => api<{ generation: VoiceGenerationDTO }>(`/voice/generations/${id}`),
    refetchInterval: (query) => {
      const s = query.state.data?.generation.status;
      return s === 'QUEUED' || s === 'PROCESSING' ? 1500 : false;
    },
  });
}

export function useVoiceMutation<T = unknown>() {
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
    onSuccess: () => qc.invalidateQueries({ queryKey: ['voice'] }),
  });
}

export interface ReferenceUploadResult {
  profile: VoiceProfileDTO;
  rejected: { name: string; error: string }[];
  warnings: Record<string, string[]>;
}

/** Envia várias gravações de referência de uma vez, com progresso. */
export function uploadReferences(
  profileId: string,
  files: File[],
  onProgress: (pct: number) => void,
): Promise<ReferenceUploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/voice/profiles/${profileId}/references`);
    const csrf = document.cookie
      .split('; ')
      .find((c) => c.startsWith('mz_csrf='))
      ?.slice(8);
    if (csrf) xhr.setRequestHeader('x-csrf-token', csrf);
    xhr.upload.onprogress = (e) =>
      e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body: Partial<ReferenceUploadResult> & { error?: { message: string } } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* resposta não JSON */
      }
      // 400 com "rejected" = nenhum arquivo aceito: o motivo de cada um vem na lista.
      if (body.profile) resolve(body as ReferenceUploadResult);
      else reject(new Error(body.error?.message ?? 'Falha ao enviar as gravações.'));
    };
    xhr.onerror = () => reject(new Error('Falha de rede durante o envio.'));
    const form = new FormData();
    for (const f of files) form.append('file', f);
    xhr.send(form);
  });
}

/** Prepara um áudio da biblioteca para envio no WhatsApp (mensagem de voz OGG/Opus). */
export function prepareGeneratedVoice(generationId: string): Promise<{ media: MediaUploadDTO }> {
  return api(`/voice/generations/${generationId}/media`, { method: 'POST' });
}

export const generationFileUrl = (id: string, format = 'mp3', download = false) =>
  `/api/voice/generations/${id}/file?format=${format}${download ? '&download=1' : ''}`;
