import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SEGMENTS, SEGMENT_PL, type PlanStep, type SalesPlan, type Template } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { useRefData } from '../../lib/queries';
import { Field } from '../../components/common';
import { useUi } from '../../components/ui';
import { KIND_PL } from './sales';

/** Ustawienia → Plan kontaktu: the steps, their templates and what happens when nobody answers. */
export function PlanSettingsPanel() {
  const plan = useRefData().data?.settings.plan;
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => rpc('templates_list', {}), staleTime: 60_000 }).data;
  return (
    <section className="panel" aria-labelledby="plan-h">
      <h2 id="plan-h">Plan kontaktu</h2>
      <p className="hint">Kolejne kroki po dodaniu leada do planu. Zmiana działa od razu, także w planach, które już trwają. Dni liczone są jako robocze.</p>
      {plan && templates ? <PlanForm key={JSON.stringify(plan)} plan={plan} templates={templates} /> : null}
    </section>
  );
}

const WHERE = ['any', ...SEGMENTS] as const;
const whole = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

function PlanForm({ plan, templates }: { plan: SalesPlan; templates: Template[] }) {
  const qc = useQueryClient();
  const { toast } = useUi();
  const statuses = (useRefData().data?.statuses ?? []).filter((s) => s.active && (s.stage === 'paused' || s.stage === 'lost'));
  const [steps, setSteps] = useState(plan.steps);
  const [finish, setFinish] = useState(plan.finish);
  const change = (i: number, p: Partial<PlanStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const names = (kind: PlanStep['kind']) => templates.filter((t) => t.kind === kind && t.active).map((t) => t.name);
  const missing = steps.flatMap((s) => Object.values(s.templates).filter((n) => !names(s.kind).includes(n)));
  const bad = steps.length === 0 || steps.some((s) => !s.name.trim() || !whole(s.days, 0, 60)) || !whole(finish.days, 1, 60) || !whole(finish.returnDays, 1, 730);
  const save = useMutation({
    mutationFn: () => rpc('plan_set', { p_plan: { steps, finish } }),
    onSuccess: () => { toast('Zapisano plan kontaktu'); void qc.invalidateQueries({ queryKey: ['ref'] }); void qc.invalidateQueries({ queryKey: ['sales'] }); void qc.invalidateQueries({ queryKey: ['work'] }); },
    onError: (e) => toast(errorText(e), 'error'),
  });
  return (
    <>
      {steps.map((s, i) => (
        <fieldset key={i} className="step"><legend>Krok {i + 1}</legend>
          <div className="grid-fields">
            <Field label="Nazwa"><input value={s.name} maxLength={80} onChange={(e) => change(i, { name: e.target.value })} /></Field>
            <Field label="Rodzaj"><select value={s.kind} onChange={(e) => change(i, { kind: e.target.value as PlanStep['kind'], templates: {} })}>{Object.entries(KIND_PL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            {i > 0 ? <Field label="Dni roboczych po poprzednim kroku"><input type="number" min={1} max={60} value={s.days} onChange={(e) => change(i, { days: Number(e.target.value) })} /></Field> : null}
          </div>
          <details><summary>{s.kind === 'call' ? 'Skrypty' : 'Szablony'} dla grup ({Object.keys(s.templates).length})</summary>
            <div className="grid-fields">{WHERE.map((w) => (
              <Field key={w} label={w === 'any' ? 'Domyślny' : SEGMENT_PL[w]}>
                <select value={s.templates[w] ?? ''} onChange={(e) => { const t = { ...s.templates }; if (e.target.value) t[w] = e.target.value; else delete t[w]; change(i, { templates: t }); }}>
                  <option value="">{w === 'any' ? '(bez szablonu)' : '(jak domyślny)'}</option>
                  {[...new Set([...names(s.kind), ...(s.templates[w] ? [s.templates[w]] : [])])].map((n) => <option key={n} value={n}>{n}{names(s.kind).includes(n) ? '' : ' (nie istnieje)'}</option>)}
                </select>
              </Field>
            ))}</div>
          </details>
          {steps.length > 1 ? <button type="button" className="link" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>Usuń krok {i + 1}</button> : null}
        </fieldset>
      ))}
      {steps.length < 10 ? <button type="button" className="btn btn-sm" onClick={() => setSteps([...steps, { kind: 'email', name: '', days: 5, templates: {} }])}>Dodaj krok</button> : null}
      <h3>Gdy nikt nie odpowie</h3>
      <div className="grid-fields">
        <Field label="Zamknąć po ostatnim kroku po (dni robocze)"><input type="number" min={1} max={60} value={finish.days} onChange={(e) => setFinish({ ...finish, days: Number(e.target.value) })} /></Field>
        <Field label="Nowy status"><select value={finish.status ?? ''} onChange={(e) => setFinish({ ...finish, status: e.target.value || null })}><option value="">pierwszy wstrzymany (zwykle „Nie teraz”)</option>{statuses.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}</select></Field>
        <Field label="Wrócić do leada za (dni)"><input type="number" min={1} max={730} value={finish.returnDays} onChange={(e) => setFinish({ ...finish, returnDays: Number(e.target.value) })} /></Field>
      </div>
      {missing.length > 0 ? <div className="alert alert-warn">Nie ma już szablonów: {[...new Set(missing)].join(', ')}. Wybierz inne.</div> : null}
      <button type="button" className="btn btn-primary" disabled={save.isPending || bad || missing.length > 0} onClick={() => save.mutate()}>{save.isPending ? 'Zapisywanie…' : 'Zapisz plan'}</button>
    </>
  );
}
