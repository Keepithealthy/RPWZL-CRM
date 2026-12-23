import { useMutation, useQueryClient } from '@tanstack/react-query';
import { rpc } from '../../lib/api';
import { fmtDateTime, fmtNum } from '../../lib/format';
import { useUi } from '../../components/ui';
import { useIsOwner } from '../auth/AuthProvider';
import { invalidateValidation } from './hooks';
import { applyAll, claudeErrorText, costUsd, startAll, useAiStatus, useCollect } from './claude';

const TRIAL_ITEMS = 200; // = TRIAL_ITEMS in api/claude.ts
const usd = (n: number) => `${n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;

/** "Sprawdź z Claude": start of a trial or a full run, progress, how often the team agreed, and the auto-approval threshold. */
export function ClaudePanel() {
  const qc = useQueryClient();
  const ui = useUi();
  const isOwner = useIsOwner();
  const status = useAiStatus();
  const s = status.data;
  const running = s?.openRuns ?? [];
  const collect = useCollect(isOwner && running.length > 0);

  const start = useMutation({
    mutationFn: startAll,
    onSuccess: (n) => ui.toast(n > 0 ? `Wysłano do Claude: ${fmtNum(n)}. Wyniki pojawią się tutaj, zwykle w ciągu godziny.` : 'Nie ma nic do oceny.'),
    onError: (e) => ui.toast(claudeErrorText(e), 'error'),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['val', 'ai'] }),
  });
  const threshold = useMutation({
    mutationFn: async (value: number | null) => {
      await rpc('ai_threshold_set', { p_value: value });
      return value === null ? null : applyAll();
    },
    onSuccess: (r) => ui.toast(r === null ? 'Claude niczego już nie zatwierdzi sam' : `Claude zatwierdził: ${fmtNum(r.applied)}${r.refused ? `, do decyzji człowieka: ${fmtNum(r.refused)}` : ''}`),
    onError: (e) => ui.toast(claudeErrorText(e), 'error'),
    onSettled: () => invalidateValidation(qc),
  });

  if (!s) return null;
  const { items, inputTokens, outputTokens } = s.finished;
  const perItem = items > 0 ? costUsd(inputTokens, outputTokens) / items : null;
  const cost = perItem === null ? '' : ` (około ${usd(perItem * s.toAssess)})`;
  const waiting = s.waiting.accept + s.waiting.reject;
  const checked = s.levels.some((l) => l.checked > 0);
  const nothingYet = items === 0 && running.length === 0;
  if (!isOwner && nothingYet) return null;
  const busy = start.isPending || threshold.isPending;

  const onStart = async (trial: boolean) => {
    const n = trial ? Math.min(TRIAL_ITEMS, s.toAssess) : s.toAssess;
    const approval = s.threshold === null ? 'Claude niczego nie zatwierdzi, tylko doda swoją ocenę.' : `Oceny z pewnością od ${s.threshold} zostaną zatwierdzone od razu.`;
    if (await ui.confirm(`Wysłać do Claude ${fmtNum(n)} pozycji? Claude dostanie nazwy, adresy, NIP-y i dane kontaktowe tych wpisów. ${approval}${trial ? '' : ` Koszt${cost || ' pokażę po próbie'}.`}`, { confirmLabel: 'Wyślij' })) start.mutate(trial);
  };
  const onThreshold = async (value: number | null) => {
    const level = s.levels.find((l) => l.from === value);
    if (value === null || await ui.confirm(`Claude od razu zatwierdzi ${fmtNum(level?.waiting ?? 0)} pozycji z pewnością od ${value}, a potem także kolejne. Każdą taką decyzję można cofnąć.`, { confirmLabel: 'Zatwierdź' })) threshold.mutate(value);
  };

  return (
    <section className="panel val-claude-panel" aria-labelledby="claude-h">
      <h2 id="claude-h">Sprawdź z Claude</h2>
      {nothingYet ? <p>Claude oceni pozycje z tego ekranu: poda decyzję, pewność i krótkie uzasadnienie. Zacznij od próby na {TRIAL_ITEMS} pozycjach — niczego nie zatwierdzi.</p> : (
        <p>
          Czeka na decyzję: <strong>{fmtNum(waiting)}</strong> z oceną Claude (tak: {fmtNum(s.waiting.accept)}, nie: {fmtNum(s.waiting.reject)}) i <strong>{fmtNum(s.waiting.unsure)}</strong>, których Claude nie jest pewien.
          {' '}Zatwierdził sam: <strong>{fmtNum(s.applied)}</strong>{s.undone > 0 ? `, cofnięte: ${fmtNum(s.undone)}` : ''}.
          {isOwner && items > 0 ? <span className="muted"> Koszt do tej pory: {usd(costUsd(inputTokens, outputTokens))}.</span> : null}
        </p>
      )}
      {running.length > 0 ? (
        <p role="status" className="alert alert-info"><span>Claude ocenia {fmtNum(running.reduce((a, r) => a + r.items, 0))} pozycji (od {fmtDateTime(running[0]!.startedAt)}). Zwykle trwa to do godziny, najwyżej dobę. {isOwner ? 'Możesz zamknąć tę stronę — wyniki odbiorę, gdy tu wrócisz.' : 'Wyniki odbierze CRM, gdy właściciel otworzy ten ekran.'}</span></p>
      ) : null}
      {collect.isError ? <p className="alert alert-error" role="alert"><span>{claudeErrorText(collect.error)}</span></p> : null}
      {s.lastError && running.length === 0 ? <p className="alert alert-warn"><span>Ostatnia ocena się nie udała ({s.lastError}). Te pozycje można wysłać ponownie.</span></p> : null}

      {isOwner ? (
        <>
          {items > 0 ? (
            <details open={s.threshold === null && waiting > 0}>
              <summary>Co Claude może zatwierdzać sam: {s.threshold === null ? 'nic' : `oceny z pewnością od ${s.threshold}`}</summary>
              <table className="grid small val-levels">
                <caption className="sr-only">Zgodność ocen Claude z decyzjami zespołu</caption>
                <thead><tr><th>Pewność od</th><th className="num">Czeka</th><th className="num">Sprawdzone przez was</th><th className="num">Zgodne z wami</th></tr></thead>
                <tbody>
                  {s.levels.map((l) => (
                    <tr key={l.from}><td>{l.from}</td><td className="num">{fmtNum(l.waiting)}</td><td className="num">{fmtNum(l.checked)}</td>
                      <td className="num">{l.checked > 0 ? `${fmtNum(l.agreed)} (${Math.round((100 * l.agreed) / l.checked)}%)` : '–'}</td></tr>
                  ))}
                </tbody>
              </table>
              {!checked ? <p className="hint">Najpierw zdecyduj sam(a) o kilkudziesięciu pozycjach z oceną Claude. Tabela pokaże, jak często się zgadzacie.</p> : null}
              <label className="field">
                <span className="field-label">Zatwierdzaj automatycznie</span>
                <select value={s.threshold ?? ''} disabled={busy} onChange={(e) => void onThreshold(e.target.value === '' ? null : Number(e.target.value))}>
                  <option value="">nic, decyduje człowiek</option>
                  {s.levels.map((l) => <option key={l.from} value={l.from}>oceny z pewnością od {l.from}</option>)}
                </select>
              </label>
            </details>
          ) : null}
          <div className="btnrow">
            {s.toAssess > 0 && nothingYet ? <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onStart(true)}>Zrób próbę na {fmtNum(Math.min(TRIAL_ITEMS, s.toAssess))} pozycjach</button> : null}
            {s.toAssess > 0 && items > 0 ? <button type="button" className="btn" disabled={busy || running.length > 0} onClick={() => void onStart(false)}>Oceń pozostałe {fmtNum(s.toAssess)}{cost}</button> : null}
            {busy ? <span className="muted" role="status">{start.isPending ? 'Wysyłanie…' : 'Zatwierdzanie…'}</span> : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
