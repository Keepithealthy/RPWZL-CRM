import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { VALIDATION, ENTITY_TYPE_PL, type AiAnswer, type LeadFilter } from '../../lib/contract';
import { rpc } from '../../lib/api';
import { Badge, Empty, ErrorBox, Pager, Spinner } from '../../components/common';
import { ValidationReasons, validationReasons } from './Checklist';
import { ClaudeNote } from './ClaudeNote';
import { useAgreeRecord, useUndoClaude } from './claude';

const PAGE = 25;

/** Third queue: leads whose effective validation status is "Do sprawdzenia" (`leads_search` with `validation: [1]`). */
export function RecordsQueue({ segment, appliedByClaude = false }: { segment: LeadFilter | null; appliedByClaude?: boolean }) {
  // `appliedByClaude`: the entries whose status Claude set, instead of the open ones
  const applied = useQuery({ queryKey: ['val', 'records', 'applied'], queryFn: () => rpc('ai_for_entries', { p_ids: null }), enabled: appliedByClaude });
  if (!appliedByClaude) return <Records filter={{ ...(segment ?? {}), validation: [VALIDATION.DO_SPRAWDZENIA] }} />;
  if (applied.isLoading) return <Spinner />;
  if (applied.isError) return <ErrorBox error={applied.error} onRetry={() => void applied.refetch()} />;
  const ids = Object.keys(applied.data ?? {}).map(Number);
  if (ids.length === 0) return <Empty title="Claude nie zdecydował jeszcze o żadnym rekordzie." />;
  return <Records filter={{ ...(segment ?? {}), entryIds: ids }} />;
}

function Records({ filter }: { filter: LeadFilter }) {
  const [page, setPage] = useState(0);
  const agree = useAgreeRecord();
  const undo = useUndoClaude();
  const busy = agree.isPending || undo.isPending;
  const count = useQuery({ queryKey: ['val', 'records', 'count', filter], queryFn: () => rpc('leads_count', { p_filter: filter }), placeholderData: keepPreviousData });
  const rows = useQuery({
    queryKey: ['val', 'records', 'rows', filter, page],
    queryFn: () => rpc('leads_search', { p_filter: filter, p_sort: null, p_offset: page * PAGE, p_limit: PAGE }),
    placeholderData: keepPreviousData,
  });
  const ids = (rows.data?.rows ?? []).map((r) => r.id);
  const answers = useQuery({ queryKey: ['val', 'records', 'ai', ids], queryFn: () => rpc('ai_for_entries', { p_ids: ids }), enabled: ids.length > 0, placeholderData: keepPreviousData }).data ?? ({} as Record<string, AiAnswer>);
  if (rows.isLoading) return <Spinner />;
  if (rows.isError) return <ErrorBox error={rows.error} onRetry={() => void rows.refetch()} />;
  const list = rows.data?.rows ?? [];
  if (list.length === 0) return <Empty title="Brak rekordów do sprawdzenia.">Wszystkie wpisy w tym widoku są zweryfikowane albo bez zastrzeżeń.</Empty>;
  return (
    <div>
      <p className="hint">Te wpisy mają błąd w danych, który system potrafi wykryć (zły NIP, e-mail w złym formacie lub z literówką). Wpisy bez działającego kontaktu znajdziesz w Leadach filtrem „brak kontaktu lub telefon nie do wybrania”. Otwórz kartę, sprawdź dane telefonicznie i wypełnij listę kontrolną.</p>
      <div className="table-wrap">
        <table className="grid small">
          <caption className="sr-only">Rekordy do sprawdzenia</caption>
          <thead><tr><th>Nazwa</th><th>Typ</th><th>Miasto</th><th>Kontakt</th><th>Co jest nie tak</th></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td><Link to={`/lead/${r.id}?tab=kontakt`}>{r.name ?? '(bez nazwy)'}</Link></td>
                <td>{ENTITY_TYPE_PL[r.entityType]}</td>
                <td>{r.miasto ?? '–'}</td>
                <td>{r.email ?? '–'}<br />{r.tel ?? ''}</td>
                <td>
                  {validationReasons(r.qflags).length > 0
                    ? <ValidationReasons qflags={r.qflags} />
                    : <Badge>oznaczony ręcznie</Badge>}
                  <RecordAnswer ai={answers[r.id]} busy={busy} onAgree={(ai) => agree.mutate({ row: r, ai })} onUndo={(id) => undo.mutate(id)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={page} pageSize={PAGE} total={count.data?.total ?? list.length} onPage={setPage} />
    </div>
  );
}

function RecordAnswer({ ai, busy, onAgree, onUndo }: { ai: AiAnswer | undefined; busy: boolean; onAgree: (ai: AiAnswer) => void; onUndo: (id: number) => void }) {
  if (!ai) return null;
  return (
    <>
      <ClaudeNote ai={ai} verdictText={{ accept: 'lead jest w porządku', reject: 'odrzuć ten wpis' }} />
      {ai.state === 'applied'
        ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onUndo(ai.id)}>Cofnij decyzję Claude</button>
        : ai.verdict !== 'unsure' ? <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onAgree(ai)}>Zgadzam się</button> : null}
    </>
  );
}
