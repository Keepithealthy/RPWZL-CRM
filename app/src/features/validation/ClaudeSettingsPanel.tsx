import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { EFFORTS, MODELS, systemPrompt } from '../../../api/_claude';
import type { AiConfig, AiEffort, AiRun } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { fmtDateTime, fmtNum } from '../../lib/format';
import { ErrorBox, Field, Spinner } from '../../components/common';
import { useUi } from '../../components/ui';
import { costPerItem, costUsd, effortName, modelName, repeatRun, usd, useAiStatus, useCollect } from './claude';
import { invalidateValidation } from './hooks';

const RUN_PL: Record<AiRun['status'], string> = { preparing: 'przygotowanie', running: 'w toku', done: 'gotowe', failed: 'nieudane' };

/** Ustawienia → Claude: model, effort, the owner's rules, the whole instruction, and the history of runs with cost and agreement. */
export function ClaudeSettingsPanel() {
  const q = useQuery({ queryKey: ['val', 'ai-config'], queryFn: () => rpc('ai_config_get', {}) });
  return (
    <section className="panel" id="claude" aria-labelledby="cl-h">
      <h2 id="cl-h">Claude — ocenianie w Walidacji</h2>
      {q.isPending ? <Spinner /> : q.isError ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : (
        <><ConfigForm key={JSON.stringify(q.data.config)} config={q.data.config} /><Runs runs={q.data.runs} config={q.data.config} /></>
      )}
    </section>
  );
}

function ConfigForm({ config }: { config: AiConfig }) {
  const qc = useQueryClient();
  const { toast, confirm } = useUi();
  const status = useAiStatus().data;
  const [c, setC] = useState(config);
  const [trial, setTrial] = useState(String(config.trialItems));
  const trialItems = Number(trial);
  const next: AiConfig = { ...c, trialItems, rules: c.rules.trim() };
  const changed = JSON.stringify(next) !== JSON.stringify(config);
  const other = next.model !== config.model || next.effort !== config.effort || next.rules !== config.rules;
  const save = useMutation({
    mutationFn: () => rpc('ai_config_set', { p_config: next }),
    onSuccess: () => { toast('Zapisano ustawienia Claude'); invalidateValidation(qc); },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const onSave = async () => {
    if (other && status?.threshold != null && !(await confirm('Automatyczne zatwierdzanie zostanie wyłączone: nowe ustawienia trzeba najpierw sprawdzić na próbie. Włączysz je ponownie w Walidacji.', { confirmLabel: 'Zapisz' }))) return;
    save.mutate();
  };
  const per1000 = (model: string) => {
    const one = status ? costPerItem(status.finished, model, c.effort) : null;
    return one === null ? '' : `, około ${usd(one * 1000)} za 1000 pozycji`;
  };
  return (
    <>
      <p className="hint">Tu wybierasz, który model ocenia pozycje i według jakich zasad. Ceny są w USD za milion tokenów (tekst wysłany / tekst odpowiedzi). Kwoty „około” to szacunek z dotychczasowych ocen; dokładny koszt pokaże próba.</p>
      <Field label="Model">
        <select value={c.model} onChange={(e) => setC({ ...c, model: e.target.value })}>
          {MODELS.some((m) => m.id === c.model) ? null : <option value={c.model}>{c.model} (niedostępny)</option>}
          {MODELS.map((m) => <option key={m.id} value={m.id}>{m.name} — {m.about} ({m.usdIn.toLocaleString('pl-PL')} / {m.usdOut.toLocaleString('pl-PL')} USD{per1000(m.id)})</option>)}
        </select>
      </Field>
      <div className="row2">
        <Field label="Dokładność (ile model się zastanawia)" hint="Wyższa kosztuje więcej, bo model dłużej analizuje.">
          <select value={c.effort} onChange={(e) => setC({ ...c, effort: e.target.value as AiEffort })}>{EFFORTS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        </Field>
        <Field label="Wielkość próby (10–500 pozycji)"><input type="number" min={10} max={500} value={trial} onChange={(e) => setTrial(e.target.value)} /></Field>
      </div>
      <Field label="Twoje zasady dla Claude" hint="Dopisywane na końcu instrukcji i ważniejsze od niej. Na przykład: „Apteki i gabinety kosmetyczne odrzucaj”.">
        <textarea rows={5} maxLength={4000} value={c.rules} onChange={(e) => setC({ ...c, rules: e.target.value })} />
      </Field>
      <details>
        <summary>Pokaż całą instrukcję, którą dostaje Claude (po angielsku)</summary>
        <pre className="prompt">{systemPrompt(c.rules)}</pre>
      </details>
      <button type="button" className="btn btn-primary" disabled={!changed || save.isPending || !Number.isInteger(trialItems) || trialItems < 10 || trialItems > 500} onClick={() => void onSave()}>Zapisz ustawienia Claude</button>
    </>
  );
}

function Runs({ runs, config }: { runs: AiRun[]; config: AiConfig }) {
  const qc = useQueryClient();
  const { toast, confirm } = useUi();
  const status = useAiStatus().data;
  const open = runs.some((r) => r.status === 'running');
  useCollect(open);
  const repeat = useMutation({
    mutationFn: (id: number) => repeatRun(id),
    onSuccess: ({ started }) => toast(started > 0 ? `Wysłano do Claude: ${fmtNum(started)}. Wynik pojawi się w tej tabeli, zwykle w ciągu godziny.` : 'Te pozycje zmieniły się albo zniknęły — nie ma czego powtórzyć.'),
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: () => invalidateValidation(qc),
  });
  const onRepeat = async (r: AiRun) => {
    const one = status ? costPerItem(status.finished, config.model, config.effort) : null;
    if (await confirm(`Ocenić te same pozycje jeszcze raz: ${modelName(config.model)}, dokładność ${effortName(config.effort)}? Nowe oceny zastąpią w Walidacji poprzednie, a w tabeli porównasz oba wyniki.${one === null ? '' : ` Koszt około ${usd(one * r.items)}.`}`, { confirmLabel: 'Powtórz' })) repeat.mutate(r.id);
  };
  if (runs.length === 0) return <p className="hint">Tu pojawi się historia ocen: model, koszt i zgodność z waszymi decyzjami. Pierwszą próbę uruchomisz w Walidacji.</p>;
  return (
    <>
      <h3>Historia ocen</h3>
      <p className="hint">Żeby porównać modele: zmień ustawienia, zapisz i kliknij „Powtórz” przy wcześniejszej próbie. „Zgodne” to ta część pozycji, przy której Claude i człowiek zdecydowali tak samo.</p>
      <div className="table-wrap">
        <table className="grid small">
          <thead><tr><th>Kiedy</th><th>Model</th><th>Dokładność</th><th className="num">Pozycje</th><th className="num">Tak / nie / nie wiem</th><th className="num">Zgodne z wami</th><th className="num">Koszt</th><th>Stan</th><th /></tr></thead>
          <tbody>
            {runs.map((r) => {
              const cost = costUsd(r.model, r.inputTokens, r.outputTokens);
              return (
                <tr key={r.id}>
                  <td>{fmtDateTime(r.startedAt)}{r.trial ? <span className="muted"> · próba</span> : null}{r.repeatOf !== null ? <span className="muted"> · powtórka</span> : null}</td>
                  <td>{modelName(r.model)}{r.rules ? <span className="muted" title={r.rules}> · z zasadami</span> : null}</td><td>{effortName(r.effort)}</td>
                  <td className="num">{fmtNum(r.items)}</td><td className="num">{r.verdicts.accept} / {r.verdicts.reject} / {r.verdicts.unsure}</td>
                  <td className="num">{r.checked > 0 ? `${r.agreed} z ${r.checked} (${Math.round((100 * r.agreed) / r.checked)}%)` : '–'}</td>
                  <td className="num">{r.status === 'done' && cost !== null ? usd(cost) : '–'}</td>
                  <td title={r.error ?? undefined}>{RUN_PL[r.status]}</td>
                  <td>{r.status === 'done' ? <button type="button" className="link" disabled={repeat.isPending || open} onClick={() => void onRepeat(r)}>Powtórz</button> : null}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
