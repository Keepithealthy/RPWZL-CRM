import { Link } from 'react-router-dom';
import { SEGMENT_PL, type WorkToday } from '../../lib/contract';
import { fmtDate, fmtDateTime, fmtNum, todayIso } from '../../lib/format';
import { Badge } from '../../components/common';
import { DO_PL, stepText } from './sales';

/** The first two parts of "Dziś": who waits for our answer, then the steps of the contact plans. */
export function WorkPanels({ work }: { work: WorkToday }) {
  const { answers, plan, counts } = work;
  return (
    <>
      {answers.length > 0 ? (
        <section className="panel"><h2>Czekają na odpowiedź ({fmtNum(counts.answers)})</h2>
          <ul className="plain">{answers.map((m) => (
            <li key={m.id}><Link to={`/lead/${m.entryId}`}>{m.entryName ?? '(bez nazwy)'}</Link> <span className="muted">· {fmtDateTime(m.createdAt)} · {m.subject}</span>
              <div className="muted clip">{m.body}</div></li>
          ))}</ul>
          <p><Link to="/clawbot">Otwórz odpowiedzi</Link></p>
        </section>
      ) : null}
      {plan.length > 0 ? (
        <section className="panel"><h2>Plan kontaktu na dziś ({fmtNum(counts.plan)})</h2>
          <div className="table-wrap"><table className="grid small">
            <thead><tr><th>Lead</th><th>Grupa</th><th>Krok</th><th>Termin</th><th>Do zrobienia</th></tr></thead>
            <tbody>{plan.map((w) => (
              <tr key={w.row.id}>
                <td><Link to={`/lead/${w.row.id}`}>{w.row.name ?? '(bez nazwy)'}</Link>{w.row.miasto ? <span className="muted"> · {w.row.miasto}</span> : null}</td>
                <td>{SEGMENT_PL[w.segment]}</td>
                <td>{stepText(w.plan)}{w.plan.problem ? <Badge tone="red">{w.plan.problem === 'bounce' ? 'e-mail wrócił' : 'zły numer'}</Badge> : null}</td>
                <td className={w.plan.dueAt < todayIso() ? 'overdue' : undefined}>{fmtDate(w.plan.dueAt)}</td>
                <td>{w.draft ? <Link to="/clawbot">Zatwierdź szkic</Link> : <Link to={`/lead/${w.row.id}`}>{w.plan.kind === 'close' ? 'Zamknij plan' : DO_PL[w.plan.kind]}</Link>}</td>
              </tr>
            ))}</tbody>
          </table></div>
          {counts.plan > plan.length ? <p className="hint">Pokazano pierwsze {plan.length}.</p> : null}
        </section>
      ) : null}
      {counts.drafts > 0 ? <section className="panel"><h2>Szkice wiadomości</h2><p>Do zatwierdzenia: <strong>{fmtNum(counts.drafts)}</strong>. <Link to="/clawbot">Otwórz szkice</Link></p></section> : null}
    </>
  );
}
