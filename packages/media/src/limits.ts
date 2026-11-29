/** Limites configuráveis de mídia (valores padrão; o API lê de variáveis de ambiente). */
export interface MediaLimits {
  maxImageBytes: number;
  maxAudioBytes: number;
  maxAudioSeconds: number;
  /** Tempo máximo da conversão com ffmpeg. */
  convertTimeoutMs: number;
}

export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  maxImageBytes: 10 * 1024 * 1024,
  maxAudioBytes: 16 * 1024 * 1024,
  maxAudioSeconds: 15 * 60,
  convertTimeoutMs: 60_000,
};

export class MediaError extends Error {
  constructor(
    readonly code:
      | 'UNSUPPORTED_TYPE'
      | 'TOO_LARGE'
      | 'TOO_LONG'
      | 'CORRUPT'
      | 'CONVERSION_FAILED'
      | 'FFMPEG_UNAVAILABLE'
      | 'EMPTY',
    message: string,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}
