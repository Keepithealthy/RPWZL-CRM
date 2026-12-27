import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LOST_PL, NEEDS, SEGMENTS, SEGMENT_PL, type LeadCard, type LeadSales, type LeadSalesPatch, type LostReason, type Need, type Segment } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { useRefData } from '../../lib/queries';
import { ErrorBox, Field, Spinner } from '../../components/common';
import { useUi } from '../../components/ui';
import { NEED_PL, useSales } from './sales';

/** Who the lead is, what it needs and what we have offered. */
export function SalesTab({ card }: { card: LeadCard }) {
  const q = useSales(card.row.id);
  if (q.isPending) return <Spinner />;
  if (!q.data) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  // a change made elsewhere (e.g. by the bot) starts the form again
  return <SalesForm key={JSON.stringify(q.data.sales)} card={card} sales={q.data.sales} />;
}

const amount = (s: string): number | null => (s.trim() === '' ? null : Number(s.replace(/\s/g, '')));

function SalesForm({ card, sales }: { card: LeadCard; sales: LeadSales }) {
  const qc = useQueryClient();
  const { toast } = useUi();
  const stage = useRefData().data?.statuses.find((s) => s.id === card.row.statusId)?.stage;
  const [v, setV] = useState({
    segment: sales.segment ?? '', brief: sales.brief ?? '', offerMonthly: String(sales.offerMonthly ?? ''), offerSetup: String(sales.offerSetup ?? ''),
    offerAt: sales.offerAt ?? '', offerNote: sales.offerNote ?? '', lostReason: sales.lostReason ?? '',
  });
  const [needs, setNeeds] = useState<Partial<Record<Need, string>>>(sales.needs);
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value });
  const badAmount = [v.offerMonthly, v.offerSetup].some((s) => { const n = amount(s); return n !== null && (!Number.isInteger(n) || n < 0 || n > 9_999_999); });

  // only what changed, so two people do not overwrite each other's fields
  const patch: LeadSalesPatch = {};
  const text = (s: string) => s.trim() || null;
  if (v.segment !== (sales.segment ?? '')) patch.segment = (v.segment || null) as Segment | null;
  if (text(v.brief) !== sales.brief) patch.brief = text(v.brief);
  if (amount(v.offerMonthly) !== sales.offerMonthly) patch.offerMonthly = amount(v.offerMonthly);
  if (amount(v.offerSetup) !== sales.offerSetup) patch.offerSetup = amount(v.offerSetup);
  if ((v.offerAt || null) !== sales.offerAt) patch.offerAt = v.offerAt || null;
  if (text(v.offerNote) !== sales.offerNote) patch.offerNote = text(v.offerNote);
  if (v.lostReason !== (sales.lostReason ?? '')) patch.lostReason = (v.lostReason || null) as LostReason | null;
  const changed = NEEDS.filter((k) => text(needs[k] ?? '') !== (sales.needs[k] ?? null));
  if (changed.length > 0) patch.needs = Object.fromEntries(changed.map((k) => [k, text(needs[k] ?? '')]));

  const save = useMutation({
    mutationFn: () => rpc('sales_set', { p_entry_id: card.row.id, p_patch: patch }),
    onSuccess: () => {
      toast('Zapisano');
      for (const k of ['sales', 'funnel', 'work', 'leads']) void qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <Field label="Grupa" hint="Od grupy zależy szablon wiadomości w planie kontaktu.">
        <select value={v.segment} onChange={set('segment')}>
          <option value="">Automatycznie: {SEGMENT_PL[sales.segmentAuto]}</option>
          {SEGMENTS.map((s) => <option key={s} value={s}>{SEGMENT_PL[s]}</option>)}
        </select>
      </Field>
      <Field label="Co wiemy przed kontaktem"><textarea rows={4} maxLength={4000} value={v.brief} onChange={set('brief')} /></Field>
      <h3>Potrzeby</h3>
      <div className="grid-fields">
        {NEEDS.map((k) => <Field key={k} label={NEED_PL[k][0]}><textarea rows={2} maxLength={500} placeholder={NEED_PL[k][1]} value={needs[k] ?? ''} onChange={(e) => setNeeds({ ...needs, [k]: e.target.value })} /></Field>)}
      </div>
      <h3>Oferta</h3>
      <div className="grid-fields">
        <Field label="Abonament miesięcznie (zł netto)"><input inputMode="numeric" value={v.offerMonthly} onChange={set('offerMonthly')} /></Field>
        <Field label="Wdrożenie jednorazowo (zł netto)"><input inputMode="numeric" value={v.offerSetup} onChange={set('offerSetup')} /></Field>
        <Field label="Data wysłania oferty"><input type="date" value={v.offerAt} onChange={set('offerAt')} /></Field>
      </div>
      <Field label="Warunki oferty" hint="Kwot i warunków Clawbot nie widzi; wie tylko, że oferta została wysłana."><textarea rows={2} maxLength={2000} value={v.offerNote} onChange={set('offerNote')} /></Field>
      {stage === 'lost' || sales.lostReason ? (
        <Field label="Powód odrzucenia"><select value={v.lostReason} onChange={set('lostReason')}><option value="">(nie podano)</option>{Object.entries(LOST_PL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
      ) : null}
      {badAmount ? <div className="alert alert-warn">Kwoty wpisz jako pełne złote, np. 1200.</div> : null}
      <button type="submit" className="btn btn-primary" disabled={save.isPending || badAmount || Object.keys(patch).length === 0}>{save.isPending ? 'Zapisywanie…' : 'Zapisz'}</button>
    </form>
  );
}
