/**
 * The import in progress, kept outside the screens so that it survives moving around the CRM (SPEC 4.10). Loaded with
 * the app shell: only types may be imported from the (large) import code here.
 */
import { useSyncExternalStore } from 'react';
import type { ImportRun } from '../../lib/contract';
import type { ImportBackend } from './backend';
import type { Analysis, AnalysisProgress, RunProgress } from './run';

export type ImportState =
  | { t: 'choose'; error?: string }
  | { t: 'analysing'; fileName: string; progress: AnalysisProgress | null }
  | { t: 'preview'; analysis: Analysis; ticks: Record<string, boolean> }
  | { t: 'running'; analysis: Analysis; progress: RunProgress | null }
  | { t: 'done'; analysis: Analysis; run: ImportRun }
  | { t: 'failed'; message: string; detail: string | null; retry: boolean; analysis: Analysis };

let state: ImportState = { t: 'choose' };
let backend: ImportBackend | null = null;
let abort: AbortController | null = null;
const listeners = new Set<() => void>();

export const getImportState = () => state;

export function setImportState(next: ImportState | ((s: ImportState) => ImportState)): void {
  state = typeof next === 'function' ? next(state) : next;
  for (const l of listeners) l();
}

export function useImportState(): ImportState {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, getImportState);
}

export const importBackend = () => backend;

/** Makes `next` the current backend; the previous one is stopped, so its pending calls fail. */
export function replaceImportBackend(next: ImportBackend | null): void {
  const old = backend;
  backend = next;
  old?.dispose();
}

export const setImportAbort = (ctl: AbortController | null) => { abort = ctl; };
export const abortImport = () => abort?.abort();

/** Back to step 1. A run being written is told to stop first (sign-out). */
export function resetImport(): void {
  abortImport();
  abort = null;
  replaceImportBackend(null);
  setImportState({ t: 'choose' });
}
