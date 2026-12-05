'use client';
import { createContext, useContext } from 'react';
import type { FlowStats } from '@/lib/flows';

export interface CanvasCtx {
  mode: 'edit' | 'stats';
  /** Avisos de validação por bloco (o texto já em português). */
  problems: Record<string, string[]>;
  stats: FlowStats['nodes'];
  selectedId: string | null;
  readOnly: boolean;
}

export const CanvasContext = createContext<CanvasCtx>({
  mode: 'edit',
  problems: {},
  stats: {},
  selectedId: null,
  readOnly: false,
});
export const useCanvas = () => useContext(CanvasContext);
