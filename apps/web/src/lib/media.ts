import type { MediaUploadDTO } from '@multizap/shared';

export const IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp';
export const AUDIO_ACCEPT =
  'audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/x-wav,audio/ogg,audio/webm,.mp3,.m4a,.wav,.ogg,.opus,.webm,.aac';

/** Upload com progresso. Os campos vão ANTES do arquivo (exigência do parser multipart). */
export function uploadMedia(
  file: File,
  kind: 'image' | 'voice',
  onProgress: (pct: number) => void,
): { promise: Promise<MediaUploadDTO>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<MediaUploadDTO>((resolve, reject) => {
    xhr.open('POST', '/api/media/upload');
    const csrf = document.cookie
      .split('; ')
      .find((c) => c.startsWith('mz_csrf='))
      ?.slice(8);
    if (csrf) xhr.setRequestHeader('x-csrf-token', csrf);
    xhr.upload.onprogress = (e) =>
      e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body: { media?: MediaUploadDTO; error?: { message: string } } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* resposta não JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.media) resolve(body.media);
      else reject(new Error(body.error?.message ?? 'Falha ao processar o arquivo.'));
    };
    xhr.onerror = () => reject(new Error('Falha de rede durante o envio.'));
    xhr.onabort = () => reject(new Error('Envio cancelado.'));
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', file);
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}

/** Descarta um rascunho de mídia que não será usado (melhor esforço). */
export function discardMedia(id: string): void {
  const csrf = document.cookie
    .split('; ')
    .find((c) => c.startsWith('mz_csrf='))
    ?.slice(8);
  void fetch(`/api/media/${id}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: csrf ? { 'x-csrf-token': csrf } : {},
  }).catch(() => undefined);
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
