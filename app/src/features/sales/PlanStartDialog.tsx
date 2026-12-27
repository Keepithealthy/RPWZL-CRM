import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { PLAN_START_MAX, type BulkTarget } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { fmtDate, leadsPl, todayIso } from '../../lib/format';
import { useRefData } from '../../lib/queries';
import { Field } from '../../components/common';
import { Modal } from '../../components/Modal';
import { useUi } from '../../components/ui';
import { invalidateLead } from '../card/hooks';
import { KIND_PL, startedText } from './sales';

/** Puts one lead or a selection on the contact plan. */
export function PlanStartDialog({ target, count, onClose, onDone }: { target: BulkTarget; count: number; onClose: () => void; onDone: () => void }) {
  const qc = useQueryClient();
  const { toast } = useUi();
  const plan = useRefData().data?.settings.plan;
  const [startAt, setStartAt] = useState(todayIso());
  const [perDay, setPerDay] = useState('4');
  const n = Number(perDay);
  const tooMany = count > PLAN_START_MAX;
  const m = useMutation({
    mutationFn: () => rpc('plan_start', { p_target: target, p_options: { startAt, ...(count > 1 ? { perDay: n } : {}) } }),
    onSuccess: (r) => {
      toast(startedText(r, fmtDate), r.started > 0 ? 'ok' : 'error');
      invalidateLead(qc);
      onDone();
    },
  });
  return (
    <Modal title="Rozpocznij plan kontaktu" onClose={onClose} footer={<>
      <button type="button" className="btn" onClick={onClose}>Anuluj</button>
      <button type="button" className="btn btn-primary" disabled={m.isPending || tooMany || !startAt || (count > 1 && (!Number.isInteger(n) || n < 1))} onClick={() => m.mutate()}>{m.isPending ? 'Zapisywanie…' : 'Rozpocznij'}</button>
    </>}>
      {plan ? <ol>{plan.steps.map((s, i) => <li key={i}>{s.name} ({KIND_PL[s.kind]}){i > 0 ? `, ${s.days} dni rob. po poprzednim` : ''}</li>)}</ol> : null}
      <p className="hint">Nic nie wyśle się samo: kroki pojawią się w odpowiednie dni na ekranie „Dziś”. Odpowiedź leada zatrzymuje plan.</p>
      <Field label="Pierwszy krok od dnia" hint="Weekendy i święta są pomijane."><input type="date" min={todayIso()} value={startAt} onChange={(e) => setStartAt(e.target.value)} /></Field>
      {count > 1 ? <Field label="Ilu leadów zaczynać dziennie" hint={`Zaznaczono: ${leadsPl(count)}. Liczą się też plany rozpoczęte wcześniej.`}><input type="number" min={1} value={perDay} onChange={(e) => setPerDay(e.target.value)} /></Field> : null}
      {tooMany ? <div className="alert alert-warn">Naraz można zacząć najwyżej {PLAN_START_MAX} planów. Zaznacz mniej leadów.</div> : null}
      {m.isError ? <div className="alert alert-error" role="alert">{errorText(m.error)}</div> : null}
    </Modal>
  );
}
