import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LOST_PL, SEGMENT_PL, type LostReason, type PlanEnd } from '../../lib/contract';
import { rpc } from '../../lib/api';
import { fmtDate, fmtNum } from '../../lib/format';
import { useRefData } from '../../lib/queries';
import { Empty, ErrorBox, Field, PageHeader, Spinner } from '../../components/common';
import { END_PL, PLN } from './sales';

const share = (part: number, all: number): string => (all === 0 ? '–' : `${fmtNum(part)} (${Math.round((100 * part) / all)}%)`);

/** Where the leads are, what is stuck and which messages work. */
export default function FunnelScreen() {
  const ref = useRefData().data;
  const [listId, setListId] = useState<number | null>(null);
  const [ownerId, setOwnerId] = useState<number | null>(null);
  const [days, setDays] = useState(90);
  const q = useQuery({ queryKey: ['funnel', listId, ownerId, days], queryFn: () => rpc('funnel', { p_list_id: listId, p_owner_id: ownerId, p_days: days }), staleTime: 60_000, placeholderData: keepPreviousData });
  const f = q.data;
  const num = (e: { target: { value: string } }) => (e.target.value ? Number(e.target.value) : null);
  const counted = (title: string, rows: Array<[string, number]>, empty: string) => (
    <section className="panel"><h2>{title}</h2>{rows.length === 0 ? <p className="muted">{empty}</p> : <table className="grid small"><tbody>{rows.map(([l, n]) => <tr key={l}><td>{l}</td><td>{fmtNum(n)}</td></tr>)}</tbody></table>}</section>
  );
  return (
    <div>
      <PageHeader title="Lejek" help="Leady, nad którymi ktoś już pracuje: na jakim są etapie, które stoją i co działa." />
      <div className="controls">
        <Field label="Lista"><select value={listId ?? ''} onChange={(e) => setListId(num(e))}><option value="">wszystkie leady w pracy</option>{(ref?.lists ?? []).map((l) => <option key={l.id} value={l.id}>{l.name} ({fmtNum(l.members)})</option>)}</select></Field>
        <Field label="Opiekun"><select value={ownerId ?? ''} onChange={(e) => setOwnerId(num(e))}><option value="">wszyscy</option>{(ref?.members ?? []).filter((m) => m.active).map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select></Field>
        <Field label="Wiadomości i zakończone plany z okresu"><select value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={30}>30 dni</option><option value={90}>90 dni</option><option value={365}>12 miesięcy</option></select></Field>
      </div>
      {q.isPending ? <Spinner /> : null}
      {q.isError ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : null}
      {f && f.total === 0 ? <Empty title="Nikt jeszcze nie pracuje nad żadnym leadem.">Zaznacz leady na ekranie „Leady” i wybierz „Rozpocznij plan kontaktu”.</Empty> : null}
      {f && f.total > 0 ? (
        <>
          <section className="panel"><h2>Etapy ({fmtNum(f.total)})</h2>
            <div className="table-wrap"><table className="grid small">
              <thead><tr><th>Status</th><th>Leady</th><th>Oferty: miesięcznie</th><th>Oferty: wdrożenia</th></tr></thead>
              <tbody>{(ref?.statuses ?? []).map((s) => ({ s, x: f.statuses.find((y) => y.statusId === s.id) })).filter(({ s, x }) => s.active || x).map(({ s, x }) => (
                <tr key={s.id}><td><span className="status-dot" style={{ ['--c' as string]: s.color }}>{s.name}</span></td><td>{fmtNum(x?.leads ?? 0)}</td><td>{x?.monthly ? PLN(x.monthly) : '–'}</td><td>{x?.setup ? PLN(x.setup) : '–'}</td></tr>
              ))}</tbody>
            </table></div>
          </section>
          <section className="panel"><h2>Stoją w miejscu ({fmtNum(f.stuckCount)})</h2>
            <p className="hint">W toku, ale bez planu kontaktu, następnego kroku, zadania i czekającej wiadomości. Najdłużej bez kontaktu na górze.</p>
            {f.stuck.length === 0 ? <p className="muted">Żaden. Każdy lead w toku ma zaplanowany następny ruch.</p> : (
              <ul className="plain">{f.stuck.map((r) => <li key={r.id}><Link to={`/lead/${r.id}`}>{r.name ?? '(bez nazwy)'}</Link> <span className="muted">· {ref?.statuses.find((s) => s.id === r.statusId)?.name} · ostatni kontakt: {fmtDate(r.lastContactAt)}</span></li>)}</ul>
            )}
            {f.stuckCount > f.stuck.length ? <p className="hint">Pokazano pierwsze {f.stuck.length}.</p> : null}
          </section>
          <section className="panel"><h2>Grupy</h2>
            <div className="table-wrap"><table className="grid small">
              <thead><tr><th>Grupa</th><th>Leady</th><th>Był kontakt</th><th>Odpowiedzieli lub rozmawiali</th></tr></thead>
              <tbody>{f.segments.map((s) => <tr key={s.segment}><td>{SEGMENT_PL[s.segment]}</td><td>{fmtNum(s.leads)}</td><td>{fmtNum(s.contacted)}</td><td>{share(s.answered, s.contacted)}</td></tr>)}</tbody>
            </table></div>
          </section>
          <section className="panel"><h2>Szablony e-maili</h2>
            {f.templates.length === 0 ? <p className="muted">W tym okresie nie wysłano e-maila z szablonu.</p> : (
              <div className="table-wrap"><table className="grid small">
                <thead><tr><th>Szablon</th><th>Wysłane</th><th>Odpowiedzi</th><th>Wróciły</th></tr></thead>
                <tbody>{f.templates.map((t) => <tr key={t.name}><td>{t.name}</td><td>{fmtNum(t.sent)}</td><td>{share(t.answered, t.sent)}</td><td>{share(t.bounced, t.sent)}</td></tr>)}</tbody>
              </table></div>
            )}
            <p className="hint">Odpowiedź liczy się ostatniemu e-mailowi wysłanemu przed nią. Przy kilkunastu wysyłkach procenty to jeszcze przypadek.</p>
          </section>
          <div className="grid-fields">
            <section className="panel"><h2>Trwające plany</h2>
              {f.plan.length === 0 ? <p className="muted">Żaden.</p> : <table className="grid small"><thead><tr><th>Krok</th><th>Leady</th><th>Na dziś</th></tr></thead><tbody>{f.plan.map((s) => <tr key={s.step}><td>{s.step}. {s.name ?? 'do zamknięcia'}</td><td>{fmtNum(s.leads)}</td><td>{fmtNum(s.due)}</td></tr>)}</tbody></table>}
            </section>
            {counted('Jak skończyły się plany', Object.entries(f.ended).map(([k, n]) => [END_PL[k as PlanEnd], n]), 'W tym okresie żaden się nie skończył.')}
            {counted('Powody odrzucenia', Object.entries(f.lost).map(([k, n]) => [k === 'unknown' ? 'nie podano' : LOST_PL[k as LostReason], n]), 'Brak odrzuconych.')}
          </div>
        </>
      ) : null}
    </div>
  );
}
