import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { LeadCard, PlanStep } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { addDaysIso, fmtDate, todayIso } from '../../lib/format';
import { useRefData } from '../../lib/queries';
import { useUi } from '../../components/ui';
import { invalidateLead } from '../card/hooks';
import { PlanStartDialog } from './PlanStartDialog';
import { DO_PL, END_PL, PROBLEM_PL, closeText, stepText, useSales } from './sales';

type Act = 'skip' | 'postpone' | 'stop' | 'resume' | 'close';
const DONE: Record<Act, string> = { skip: 'Krok pominięty', postpone: 'Krok odłożony', stop: 'Plan zatrzymany', resume: 'Plan wznowiony', close: 'Plan zamknięty' };

/** The contact plan at the top of the card: what to do now, and how to change it. */
export function PlanPanel({ card, onDo }: { card: LeadCard; onDo: (kind: PlanStep['kind'], template: string | null) => void }) {
  const qc = useQueryClient();
  const { toast } = useUi();
  const settings = useRefData().data?.settings.plan;
  const id = card.row.id;
  const q = useSales(id);
  const [starting, setStarting] = useState(false);
  const [until, setUntil] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: ({ action, date }: { action: Act; date?: string }) => rpc('plan_act', { p_entry_id: id, p_action: action, p_date: date ?? null }),
    onSuccess: (_, v) => { toast(DONE[v.action]); setUntil(null); },
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: () => invalidateLead(qc, id),
  });
  if (!q.data) return q.isError ? <p className="hint">Nie udało się wczytać planu kontaktu. <button type="button" className="link" onClick={() => void q.refetch()}>Spróbuj ponownie</button></p> : null;
  const p = q.data.plan;
  const button = (action: Act, label: string, primary = false) => <button type="button" className={`btn btn-sm${primary ? ' btn-primary' : ''}`} disabled={act.isPending} onClick={() => act.mutate({ action })}>{label}</button>;
  const start = card.row.dnc ? null : <button type="button" className="btn btn-sm" onClick={() => setStarting(true)}>{p ? 'Zacznij od początku' : 'Rozpocznij plan'}</button>;
  return (
    <section className="plan" aria-label="Plan kontaktu">
      <div className="btnrow">
        <strong>Plan kontaktu</strong>
        {!p ? <><span className="muted">nie rozpoczęty</span>{start}</> : p.state !== 'active' ? (
          <><span className="muted">zakończony {fmtDate(p.endedAt)}: {p.reason ? END_PL[p.reason] : ''}</span>{card.row.dnc || p.reason === 'finished' ? null : button('resume', 'Wznów')}{start}</>
        ) : (
          <>
            <span>{stepText(p)} · <span className={p.dueAt < todayIso() ? 'overdue' : undefined}>{fmtDate(p.dueAt)}</span></span>
            {p.kind === 'close' ? button('close', closeText(settings), true) : (
              <><button type="button" className="btn btn-sm btn-primary" onClick={() => onDo(p.kind as PlanStep['kind'], p.template)}>{DO_PL[p.kind]}</button>{button('skip', 'Pomiń krok')}</>
            )}
            {until === null ? <button type="button" className="btn btn-sm" onClick={() => setUntil(addDaysIso(1))}>Odłóż</button> : (
              <><input type="date" aria-label="Odłóż do dnia" min={todayIso()} value={until} onChange={(e) => setUntil(e.target.value)} /><button type="button" className="btn btn-sm" disabled={!until || act.isPending} onClick={() => act.mutate({ action: 'postpone', date: until })}>Zapisz datę</button></>
            )}
            {button('stop', 'Zatrzymaj')}
          </>
        )}
      </div>
      {p?.state === 'active' && p.problem ? <div className="alert alert-warn">{PROBLEM_PL[p.problem]}</div> : null}
      {q.data.draft ? <p className="hint">Szkic wiadomości do tego leada czeka na ekranie <Link to="/clawbot">Clawbot</Link>.</p> : null}
      {starting ? <PlanStartDialog target={{ entryIds: [id] }} count={1} onClose={() => setStarting(false)} onDone={() => setStarting(false)} /> : null}
    </section>
  );
}
