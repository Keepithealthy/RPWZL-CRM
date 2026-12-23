import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BotConfig, BotPanel } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { fmtDateTime, fmtNum } from '../../lib/format';
import { useRefData } from '../../lib/queries';
import { ErrorBox, Field, Spinner } from '../../components/common';
import { useUi } from '../../components/ui';
import { callMail, mailErrorText, useBotPanel } from './bot';

const STATE_KEY = 'rpwzl.googleState';
const redirectUri = () => `${window.location.origin}/ustawienia`;

/** Ustawienia → Clawbot: the switch, the list, limits, autonomy, rules, the mailbox and how to connect the bot. */
export function BotSettingsPanel() {
  const q = useBotPanel();
  return (
    <section className="panel" id="clawbot" aria-labelledby="bs-h">
      <h2 id="bs-h">Clawbot</h2>
      {q.isPending ? <Spinner /> : !q.data ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : (
        <><BotForm key={JSON.stringify({ ...q.data.config, enabled: null })} config={q.data.config} /><Mailbox mailbox={q.data.mailbox} /><Connection /></>
      )}
    </section>
  );
}

const NUMBERS = { changesPerDay: [1, 2000], sendsPerDay: [0, 500], repliesPerLead: [0, 20], hoursFrom: [0, 23], hoursTo: [1, 24] } as const;
type NumberKey = keyof typeof NUMBERS;

function BotForm({ config }: { config: BotConfig }) {
  const qc = useQueryClient();
  const { toast, confirm } = useUi();
  const lists = useRefData().data?.lists ?? [];
  const [c, setC] = useState(config);
  const [n, setN] = useState(() => Object.fromEntries(Object.keys(NUMBERS).map((k) => [k, String(config[k as NumberKey])])) as Record<NumberKey, string>);
  const numbers = Object.fromEntries(Object.entries(n).map(([k, v]) => [k, Number(v)])) as Record<NumberKey, number>;
  const bad = (Object.keys(NUMBERS) as NumberKey[]).some((k) => n[k].trim() === '' || !Number.isInteger(numbers[k]) || numbers[k] < NUMBERS[k][0] || numbers[k] > NUMBERS[k][1]) || numbers.hoursFrom >= numbers.hoursTo;
  const save = useMutation({
    mutationFn: (p: Partial<BotConfig>) => rpc('bot_config_set', { p_config: p }),
    onSuccess: () => { toast('Zapisano ustawienia Clawbota'); void qc.invalidateQueries({ queryKey: ['bot'] }); },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const onSave = async () => {
    if (c.autonomy === 'all' && config.autonomy !== 'all' && !(await confirm('Clawbot będzie sam wysyłał także pierwsze wiadomości do leadów z listy, bez zatwierdzania. Na pewno?', { confirmLabel: 'Tak, zapisz' }))) return;
    save.mutate({ ...c, ...numbers, enabled: config.enabled });
  };
  const num = (k: NumberKey, label: string, hint?: string) => (
    <Field label={`${label} (${NUMBERS[k][0]}–${NUMBERS[k][1]})`} hint={hint}><input type="number" min={NUMBERS[k][0]} max={NUMBERS[k][1]} value={n[k]} onChange={(e) => setN({ ...n, [k]: e.target.value })} /></Field>
  );
  return (
    <>
      <p className="hint">Clawbot szuka leadów, czyta karty, dodaje notatki i zadania, zmienia status i następny krok oraz pisze wiadomości. Nie może usuwać, eksportować, importować, zatwierdzać w Walidacji ani zdejmować „nie kontaktować”.</p>
      <p><strong>{config.enabled ? 'Włączony.' : 'Wyłączony.'}</strong> <button type="button" className={`btn${config.enabled ? ' btn-danger' : ' btn-primary'}`} disabled={save.isPending} onClick={() => save.mutate({ enabled: !config.enabled })}>{config.enabled ? 'Wyłącz Clawbota' : 'Włącz Clawbota'}</button></p>
      <Field label="Lista leadów, na których pracuje" hint="Listę tworzysz w Leadach (zaznacz leady i dodaj do listy). Danych kontaktowych innych leadów bot nie zobaczy.">
        <select value={c.listId ?? ''} onChange={(e) => setC({ ...c, listId: e.target.value === '' ? null : Number(e.target.value) })}>
          <option value="">— wybierz listę —</option>
          {lists.map((l) => <option key={l.id} value={l.id}>{l.name} ({fmtNum(l.members)})</option>)}
        </select>
      </Field>
      <Field label="Co może wysłać bez zatwierdzenia" hint="SMS-y zawsze wysyła człowiek ze swojego telefonu.">
        <select value={c.autonomy} onChange={(e) => setC({ ...c, autonomy: e.target.value as BotConfig['autonomy'] })}>
          <option value="none">nic — każdy e-mail zatwierdza człowiek</option>
          <option value="replies">odpowiedzi w trwającej rozmowie; pierwszy e-mail zatwierdza człowiek</option>
          <option value="all">wszystkie e-maile, także pierwsze</option>
        </select>
      </Field>
      <div className="grid-fields">
        {num('changesPerDay', 'Zmian dziennie')}
        {num('sendsPerDay', 'E-maili dziennie', 'Razem z tymi, które zatwierdza człowiek.')}
        {num('repliesPerLead', 'Automatycznych e-maili do jednego leada dziennie')}
        {num('hoursFrom', 'Sam wysyła od godziny')}
        {num('hoursTo', 'do godziny')}
      </div>
      <label className="check"><input type="checkbox" checked={c.workdays} onChange={(e) => setC({ ...c, workdays: e.target.checked })} /> Sam wysyła tylko od poniedziałku do piątku</label>
      <Field label="Zasady dla Clawbota" hint="Co sprzedajecie, komu, jakim tonem, jakie ceny może podać, czego nie obiecywać, kiedy oddać rozmowę człowiekowi. Bot czyta to na początku każdej pracy.">
        <textarea rows={8} maxLength={8000} value={c.rules} onChange={(e) => setC({ ...c, rules: e.target.value })} />
      </Field>
      <div className="row2">
        <Field label="Nazwa nadawcy e-maili"><input maxLength={100} value={c.fromName} onChange={(e) => setC({ ...c, fromName: e.target.value })} placeholder="np. Zespół Keep It Healthy" /></Field>
        <Field label="Podpis pod e-mailem"><textarea rows={3} maxLength={1000} value={c.signature} onChange={(e) => setC({ ...c, signature: e.target.value })} /></Field>
      </div>
      {bad ? <p className="alert alert-error"><span>Sprawdź liczby: mieszczą się w podanych zakresach, a godzina „od” jest wcześniejsza niż „do”.</span></p> : null}
      <button type="button" className="btn btn-primary" disabled={bad || save.isPending} onClick={() => void onSave()}>Zapisz ustawienia Clawbota</button>
    </>
  );
}

function Mailbox({ mailbox }: { mailbox: BotPanel['mailbox'] }) {
  const qc = useQueryClient();
  const { toast, confirm } = useUi();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['bot'] });
  const connect = useMutation({
    mutationFn: (code: string) => callMail<{ address: string }>({ action: 'connect', code, redirectUri: redirectUri() }),
    onSuccess: (r) => { toast(`Połączono skrzynkę ${r.address}`); refresh(); },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const authorize = useMutation({
    mutationFn: async () => {
      const state = crypto.randomUUID();
      const { url } = await callMail<{ url: string }>({ action: 'authorize', redirectUri: redirectUri(), state });
      window.sessionStorage.setItem(STATE_KEY, state);
      window.location.assign(url);
    },
    onError: (e) => toast(errorText(e), 'error'),
  });
  const disconnect = useMutation({ mutationFn: () => callMail({ action: 'disconnect' }), onSuccess: () => { toast('Skrzynka odłączona'); refresh(); }, onError: (e) => toast(errorText(e), 'error') });

  // Google sends the owner back here with ?code=…&state=…; the state must be the one this tab asked with
  const finish = connect.mutate;
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const state = p.get('state');
    if (!state || !(p.has('code') || p.has('error'))) return;
    const asked = window.sessionStorage.getItem(STATE_KEY);
    window.sessionStorage.removeItem(STATE_KEY);
    window.history.replaceState(window.history.state, '', '/ustawienia#clawbot');
    if (asked !== state) toast('To potwierdzenie z Google nie pasuje do tej karty przeglądarki. Połącz skrzynkę jeszcze raz.', 'error');
    else if (p.has('error')) toast('Google nie dał zgody na dostęp do skrzynki.', 'error');
    else finish(p.get('code')!);
  }, [finish, toast]);

  return (
    <>
      <h3>Skrzynka e-mail</h3>
      {mailbox ? (
        <>
          <p>Połączona: <strong>{mailbox.address}</strong>. {mailbox.syncedAt ? `Ostatnio sprawdzona: ${fmtDateTime(mailbox.syncedAt)}.` : ''}</p>
          {mailbox.error ? <p className="alert alert-error"><span>{mailErrorText(mailbox.error)}</span></p> : null}
          <div className="btnrow">
            <button type="button" className="btn" disabled={authorize.isPending} onClick={() => authorize.mutate()}>Połącz ponownie lub zmień skrzynkę</button>
            <button type="button" className="btn btn-danger" disabled={disconnect.isPending} onClick={() => void confirm('Odłączyć skrzynkę? CRM przestanie wysyłać i odbierać e-maile. Historia zostanie.', { confirmLabel: 'Odłącz', danger: true }).then((ok) => { if (ok) disconnect.mutate(); })}>Odłącz</button>
          </div>
        </>
      ) : (
        <>
          <p>Nie jest połączona. Bez niej szkice e-maili wysyłasz ze swojej poczty. Na ekranie Google zaloguj się na skrzynkę przeznaczoną dla Clawbota, nie na swoją.</p>
          <button type="button" className="btn btn-primary" disabled={authorize.isPending || connect.isPending} onClick={() => authorize.mutate()}>{connect.isPending ? 'Łączę…' : 'Połącz skrzynkę Google'}</button>
        </>
      )}
    </>
  );
}

function Connection() {
  const { toast } = useUi();
  const members = useQuery({ queryKey: ['members'], queryFn: () => rpc('members_list', {}) }).data ?? [];
  const bot = members.find((m) => m.role === 'bot' && m.active);
  const [password, setPassword] = useState('');
  const token = bot && password ? btoa(String.fromCharCode(...new TextEncoder().encode(`${bot.email}:${password}`))) : '';
  const url = `${window.location.origin}/api/mcp`;
  const command = `openclaw mcp set rpwzl-crm '${JSON.stringify({ url, transport: 'streamable-http', headers: { Authorization: 'Basic ${RPWZL_CRM_TOKEN}' }, requestTimeoutMs: 60000 })}'`;
  const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => toast('Skopiowano'), () => toast('Nie udało się skopiować — zaznacz tekst ręcznie', 'error'));
  return (
    <details>
      <summary>Jak podłączyć Clawbota (OpenClaw)</summary>
      <ol>
        <li>{bot ? <>Konto bota: <strong>{bot.email}</strong>.</> : 'W menu Użytkownicy dodaj konto z rolą „bot”, a w Supabase załóż mu hasło (tak samo jak każdemu użytkownikowi).'}</li>
        <li>
          <Field label="Hasło konta bota" hint="Zostaje w tej karcie przeglądarki: służy tylko do ułożenia poniższej linii."><input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} disabled={!bot} /></Field>
          {token ? <>Na komputerze z OpenClaw dopisz tę linię do pliku <code>~/.openclaw/.env</code> (to jest hasło bota, nie wysyłaj jej nikomu): <button type="button" className="btn btn-sm" onClick={() => copy(`RPWZL_CRM_TOKEN=${token}`)}>Kopiuj linię</button></> : null}
        </li>
        <li>W terminalu na tym komputerze uruchom: <button type="button" className="btn btn-sm" onClick={() => copy(command)}>Kopiuj polecenie</button><pre className="prompt">{command}</pre></li>
        <li>Sprawdź połączenie: <code>openclaw mcp doctor rpwzl-crm --probe</code></li>
        <li>Napisz do Clawbota: „Użyj rpwzl-crm. Zacznij od crm_status, potem read_inbox”.</li>
      </ol>
      <p className="hint">Inny program z obsługą MCP: adres <code>{url}</code>, nagłówek <code>Authorization: Basic …</code> z tą samą wartością.</p>
    </details>
  );
}
