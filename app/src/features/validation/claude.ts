/** Browser side of "Sprawdź z Claude": calls of the Vercel function /api/claude and of the ai_* RPCs. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { EFFORTS, MODELS } from '../../../api/_claude';
import { VALIDATION, type AiAnswer, type AiEffort, type AiStatus, type LeadRow } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { callFunction } from '../../lib/fn';
import { useUi } from '../../components/ui';
import { invalidateValidation } from './hooks';

export const modelName = (id: string | null): string => MODELS.find((m) => m.id === id)?.name ?? id ?? '–';
export const effortName = (id: AiEffort | null): string => EFFORTS.find((e) => e.id === id)?.name ?? '–';
/** null for a model that is no longer on the list */
export function costUsd(model: string | null, inputTokens: number, outputTokens: number): number | null {
  const m = MODELS.find((x) => x.id === model);
  return m ? (inputTokens * m.usdIn + outputTokens * m.usdOut) / 1e6 : null;
}
export const usd = (n: number): string => `${n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
/** Expected cost of one item with these settings, from the use measured so far: with the same settings, else with any. */
export function costPerItem(finished: AiStatus['finished'], model: string, effort: AiEffort): number | null {
  const same = finished.filter((f) => f.model === model && f.effort === effort);
  const from = same.length > 0 ? same : finished;
  const sum = (k: 'items' | 'inputTokens' | 'outputTokens') => from.reduce((a, f) => a + f[k], 0);
  const cost = costUsd(model, sum('inputTokens'), sum('outputTokens'));
  return cost === null || sum('items') === 0 ? null : cost / sum('items');
}

const ERROR_PL: Record<string, string> = {
  no_key: 'Brakuje klucza Claude. Dodaj w Vercel (projekt rpwzl-crm → Settings → Environment Variables) zmienną RPWZL_CRM_CLAUDE_API_KEY i wdróż aplikację ponownie.',
  bad_key: 'Claude odrzucił klucz API. Sprawdź zmienną RPWZL_CRM_CLAUDE_API_KEY w Vercel albo utwórz nowy klucz w Claude Console.',
  no_credit: 'Na koncie Claude Console skończyły się środki. Doładuj je i spróbuj ponownie.',
  unknown_model: 'Wybrany model nie jest już dostępny. Wybierz inny w Ustawieniach, w części „Claude”.',
  claude_busy: 'Claude jest chwilowo przeciążony albo przekroczono limit. Spróbuj ponownie za kilka minut.',
};
const FALLBACK_PL = 'Nie udało się połączyć z Claude. Spróbuj ponownie; jeśli się powtarza, daj znać osobie, która opiekuje się CRM.';

type Start = { action: 'start'; trial: boolean; repeatRun?: number };
const callClaude = <T,>(body: Start | { action: 'collect' }): Promise<T> => callFunction<T>('claude', body, ERROR_PL, FALLBACK_PL);

export function useAiStatus() {
  return useQuery({ queryKey: ['val', 'ai'], queryFn: () => rpc('ai_status', {}) });
}

/** Approves everything at or above the threshold, in short calls. */
export async function applyAll(): Promise<{ applied: number; refused: number }> {
  let applied = 0;
  let refused = 0;
  for (;;) {
    const r = await rpc('ai_apply', { p_limit: 25 });
    applied += r.applied;
    refused += r.refused;
    if (r.remaining === 0 || r.applied + r.refused === 0) return { applied, refused };
  }
}

/** One batch for a trial; a full run sends batch after batch until nothing is left to assess. */
export async function startAll(trial: boolean): Promise<number> {
  let total = 0;
  for (;;) {
    const { started } = await callClaude<{ started: number }>({ action: 'start', trial });
    total += started;
    if (trial || started === 0) return total;
  }
}

/** Assesses the items of an earlier run again with the present settings, to compare the two. */
export const repeatRun = (run: number): Promise<{ started: number }> => callClaude({ action: 'start', trial: true, repeatRun: run });

/** While batches are open, asks every minute whether they are ready; the answers above the threshold are then approved. */
export function useCollect(enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['claude-collect'],
    queryFn: async () => {
      const r = await callClaude<{ finished: number; open: number }>({ action: 'collect' });
      if (r.finished > 0) {
        await applyAll();
        invalidateValidation(qc);
      }
      return r;
    },
    enabled, refetchInterval: 60_000, retry: false, staleTime: 0, gcTime: 0,
  });
}

export function useUndoClaude() {
  const qc = useQueryClient();
  const ui = useUi();
  return useMutation({
    mutationFn: (id: number) => rpc('ai_undo', { p_id: id }),
    onSuccess: () => ui.toast('Cofnięto decyzję Claude — pozycja wróciła do otwartych'),
    onError: (e) => ui.toast(errorText(e), 'error'),
    onSettled: () => invalidateValidation(qc),
  });
}

/** "Zgadzam się" on a record: the person's own decision, with the e-mail Claude corrected. */
export function useAgreeRecord() {
  const qc = useQueryClient();
  const ui = useUi();
  return useMutation({
    mutationFn: async ({ row, ai }: { row: LeadRow; ai: AiAnswer }) => {
      if (ai.verdict === 'accept' && ai.fixedEmail) {
        await rpc('contact_upsert', { p_entry_id: row.id, p_contact: { kind: 'email', value: ai.fixedEmail, isPrimary: true, note: 'poprawiony przez Claude' } });
      }
      await rpc('lead_update', { p_entry_id: row.id, p_version: row.version, p_patch: { validation: ai.verdict === 'accept' ? VALIDATION.ZWERYFIKOWANY : VALIDATION.ODRZUCONY, validationNote: ai.reason } });
    },
    onSuccess: (_, { ai }) => ui.toast(ai.verdict === 'accept' ? 'Zapisano: zweryfikowany' : 'Zapisano: odrzucony'),
    onError: (e) => ui.toast(errorText(e), 'error'),
    onSettled: () => invalidateValidation(qc),
  });
}
