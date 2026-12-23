/** Browser side of "Sprawdź z Claude": calls of the Vercel function /api/claude and of the ai_* RPCs. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { VALIDATION, type AiAnswer, type LeadRow } from '../../lib/contract';
import { errorText, rpc, toCrmError } from '../../lib/api';
import { supabase } from '../../lib/supabase';
import { useUi } from '../../components/ui';
import { invalidateValidation } from './hooks';

/** Message Batches price of the model in api/claude.ts, USD per million tokens. */
const USD_IN = 2;
const USD_OUT = 10;
export const costUsd = (inputTokens: number, outputTokens: number): number => (inputTokens * USD_IN + outputTokens * USD_OUT) / 1e6;

const ERROR_PL: Record<string, string> = {
  no_key: 'Brakuje klucza Claude. Dodaj w Vercel (projekt rpwzl-crm → Settings → Environment Variables) zmienną RPWZL_CRM_CLAUDE_API_KEY i wdróż aplikację ponownie.',
  bad_key: 'Claude odrzucił klucz API. Sprawdź zmienną RPWZL_CRM_CLAUDE_API_KEY w Vercel albo utwórz nowy klucz w Claude Console.',
  no_credit: 'Na koncie Claude Console skończyły się środki. Doładuj je i spróbuj ponownie.',
  claude_busy: 'Claude jest chwilowo przeciążony albo przekroczono limit. Spróbuj ponownie za kilka minut.',
};
const FALLBACK_PL = 'Nie udało się połączyć z Claude. Spróbuj ponownie; jeśli się powtarza, daj znać osobie, która opiekuje się CRM.';

export class ClaudeError extends Error {}
export const claudeErrorText = (e: unknown): string => (e instanceof ClaudeError ? e.message : errorText(e));

async function callClaude<T>(body: { action: 'start'; trial: boolean } | { action: 'collect' }): Promise<T> {
  const { data } = await supabase.auth.getSession();
  let res: Response;
  try {
    res = await fetch('/api/claude', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token ?? ''}` },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw toCrmError(e);
  }
  const out = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (res.ok && out) return out;
  if (out?.error === 'database' && out.code) throw toCrmError({ code: out.code });
  throw new ClaudeError(ERROR_PL[out?.error ?? ''] ?? FALLBACK_PL);
}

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
