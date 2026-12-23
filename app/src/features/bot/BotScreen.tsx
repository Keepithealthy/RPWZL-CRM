import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BotPanel, Message, MessageStatus } from '../../lib/contract';
import { errorText, rpc } from '../../lib/api';
import { fmtDateTime, fmtNum } from '../../lib/format';
import { mailtoLink, openExternalLink, smsLink } from '../../lib/links';
import { memberName, useRefData } from '../../lib/queries';
import { Badge, Empty, ErrorBox, Field, PageHeader, Spinner } from '../../components/common';
import { useUi } from '../../components/ui';
import { useIsOwner } from '../auth/AuthProvider';
import { callMail, invalidateBot, mailErrorText, useBotPanel } from './bot';

const STATUS_PL: Record<MessageStatus, string> = { draft: 'szkic', sending: 'wysyłanie', sent: 'wysłana', failed: 'nieudana', rejected: 'odrzucona', new: 'czeka na odpowiedź', handled: 'załatwiona' };
const ACTION_PL: Record<string, string> = { lead: 'Zmienił leada', note: 'Dodał notatkę', task: 'Dodał zadanie', task_done: 'Wykonał zadanie', draft: 'Napisał szkic', sent: 'Wysłał sam', handled: 'Uznał za załatwione' };
const PAGE = 50;

export default function BotScreen() {
  const qc = useQueryClient();
  const isOwner = useIsOwner();
  const { toast } = useUi();
  const q = useBotPanel();
  const p = q.data;
  // while somebody looks at this screen, the mailbox is checked every two minutes
  const sync = useQuery({
    queryKey: ['mail-sync'], enabled: Boolean(p?.mailbox), refetchInterval: 120_000, retry: false, staleTime: 0, gcTime: 0,
    queryFn: async () => {
      const r = await callMail<{ added: number }>({ action: 'sync' }).finally(() => void qc.invalidateQueries({ queryKey: ['bot'] }));
      if (r.added > 0) invalidateBot(qc);
      return r;
    },
  });
  if (q.isPending) return <Spinner />;
  if (!p) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const drafts = p.open.filter((m) => m.direction === 'out');
  const answers = p.open.filter((m) => m.direction === 'in');
  return (
    <div>
      <PageHeader title="Clawbot" help="Wiadomości przygotowane przez Clawbota, odpowiedzi od leadów i wszystko, co bot zrobił.">
        {p.mailbox ? <button type="button" className="btn" disabled={sync.isFetching} onClick={() => void sync.refetch().then((r) => { if (r.data) toast(r.data.added > 0 ? `Nowe wiadomości: ${r.data.added}` : 'Brak nowych wiadomości'); })}>{sync.isFetching ? 'Sprawdzam…' : 'Sprawdź skrzynkę'}</button> : null}
      </PageHeader>
      <Summary p={p} isOwner={isOwner} />
      {sync.isError ? <p className="alert alert-error" role="alert"><span>{errorText(sync.error)}</span></p> : null}

      <section className="panel" aria-labelledby="bd-h">
        <h2 id="bd-h">Do zatwierdzenia ({fmtNum(drafts.length)})</h2>
        {drafts.length === 0 ? <Empty title="Nic nie czeka na zatwierdzenie." /> : drafts.map((m) => <Draft key={`${m.id}:${m.status}:${m.createdAt}`} m={m} mailbox={p.mailbox !== null} now={q.dataUpdatedAt} />)}
      </section>
      <section className="panel" aria-labelledby="ba-h">
        <h2 id="ba-h">Odpowiedzi od leadów ({fmtNum(answers.length)})</h2>
        {answers.length === 0 ? <Empty title="Nikt nie czeka na odpowiedź." /> : answers.map((m) => <Answer key={m.id} m={m} />)}
      </section>
      <History />
      <section className="panel" aria-labelledby="bl-h">
        <h2 id="bl-h">Dziennik Clawbota</h2>
        {p.log.length === 0 ? <Empty title="Clawbot jeszcze nic nie zrobił." /> : (
          <div className="table-wrap"><table className="grid small">
            <thead><tr><th>Kiedy</th><th>Co</th><th>Lead</th><th>Szczegóły</th></tr></thead>
            <tbody>{p.log.map((g, i) => (
              <tr key={i}><td>{fmtDateTime(g.at)}</td><td>{ACTION_PL[g.action] ?? g.action}</td><td>{g.entryId ? <Link to={`/lead/${g.entryId}`}>{g.entryName ?? `#${g.entryId}`}</Link> : '–'}</td><td>{g.detail}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </div>
  );
}

function Summary({ p, isOwner }: { p: BotPanel; isOwner: boolean }) {
  const ref = useRefData().data;
  const list = ref?.lists.find((l) => l.id === p.config.listId);
  return (
    <p className={`alert ${p.config.enabled ? 'alert-info' : 'alert-warn'}`}>
      <span>
        {p.config.enabled ? <>Clawbot jest włączony. Pracuje na liście: <strong>{list ? `${list.name} (${fmtNum(list.members)})` : 'nie wybrano'}</strong>. Dziś zmiany: {fmtNum(p.today.changes)} z {fmtNum(p.config.changesPerDay)}, wysłane e-maile: {fmtNum(p.today.sends)} z {fmtNum(p.config.sendsPerDay)}.</> : 'Clawbot jest wyłączony: niczego nie czyta i nie zmienia.'}
        {' '}{p.mailbox ? `Skrzynka: ${p.mailbox.address}${p.mailbox.error ? ` (problem: ${mailErrorText(p.mailbox.error)})` : ''}.` : 'Skrzynka pocztowa nie jest połączona.'}
        {isOwner ? <> <Link to="/ustawienia#clawbot">Ustawienia Clawbota</Link></> : null}
      </span>
    </p>
  );
}

function useDecide() {
  const qc = useQueryClient();
  const { toast } = useUi();
  return useMutation({
    mutationFn: ({ id, action, patch }: { id: number; action: 'reject' | 'sent_by_hand' | 'restore' | 'handled' | 'reopen'; patch?: { reason?: string; to?: string; subject?: string; body?: string } }) => rpc('message_decide', { p_id: id, p_action: action, p_patch: patch ?? null }),
    onSuccess: (_, v) => toast({ reject: 'Szkic odrzucony', sent_by_hand: 'Zapisano jako wysłane', restore: 'Wiadomość wróciła do szkiców', handled: 'Oznaczono jako załatwione', reopen: 'Wiadomość znów czeka na odpowiedź' }[v.action]),
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: () => invalidateBot(qc),
  });
}

function Draft({ m, mailbox, now }: { m: Message; mailbox: boolean; now: number }) {
  const qc = useQueryClient();
  const { toast } = useUi();
  const decide = useDecide();
  const [to, setTo] = useState(m.to ?? '');
  const [subject, setSubject] = useState(m.subject ?? '');
  const [body, setBody] = useState(m.body);
  const [reason, setReason] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const email = m.kind === 'email';
  const send = useMutation({
    mutationFn: () => callMail<{ result: 'sent' | 'failed' | 'unknown'; error?: string }>({ action: 'send', id: m.id, to, subject, body }),
    onSuccess: (r) => (r.result === 'sent' ? toast('E-mail wysłany') : toast(mailErrorText(r.error ?? ''), 'error')),
    onError: (e) => toast(errorText(e), 'error'),
    onSettled: () => invalidateBot(qc),
  });
  const busy = send.isPending || decide.isPending;
  const incomplete = !to.trim() || !body.trim() || (email && !subject.trim());
  const head = <h3><Link to={`/lead/${m.entryId}`}>{m.entryName ?? `#${m.entryId}`}</Link>{m.miasto ? <span className="muted"> · {m.miasto}</span> : null} <Badge tone={m.status === 'failed' ? 'red' : 'blue'}>{email ? 'e-mail' : 'SMS'}{m.status === 'draft' ? '' : `, ${STATUS_PL[m.status]}`}</Badge></h3>;
  if (m.status === 'sending') {
    const stuck = m.decidedAt !== null && now - Date.parse(m.decidedAt) > 10 * 60_000;
    return (
      <article className="msg">{head}
        <p>{m.subject} → {m.to}</p>
        {stuck ? <><p className="alert alert-warn"><span>Gmail nie potwierdził tej wysyłki. Sprawdź w Gmailu folder „Wysłane”. Jeśli wiadomości tam nie ma, przywróć szkic.</span></p>
          <div className="btnrow"><button type="button" className="btn" disabled={busy} onClick={() => decide.mutate({ id: m.id, action: 'restore' })}>Nie poszła — przywróć szkic</button></div></> : <p className="muted">Trwa wysyłanie.</p>}
      </article>
    );
  }
  const openLink = () => {
    const href = email ? mailtoLink(to, subject, body).href : smsLink(to, body);
    if (!href) { toast('To nie wygląda na numer telefonu', 'error'); return; }
    openExternalLink(href);
    setOpened(true);
  };
  return (
    <article className="msg" aria-label={`Szkic: ${m.entryName ?? m.entryId}`}>{head}
      {m.note ? <p className="muted">Clawbot: {m.note}</p> : null}
      {m.error ? <p className="alert alert-error"><span>{mailErrorText(m.error)}</span></p> : null}
      {m.answers ? <blockquote className="quote">{m.answers}</blockquote> : null}
      <div className={email ? 'row2' : undefined}>
        <Field label="Do"><input value={to} onChange={(e) => setTo(e.target.value)} inputMode={email ? 'email' : 'tel'} /></Field>
        {email ? <Field label="Temat"><input value={subject} maxLength={500} onChange={(e) => setSubject(e.target.value)} /></Field> : null}
      </div>
      <Field label="Treść"><textarea rows={Math.min(14, Math.max(4, body.split('\n').length + 2))} maxLength={5000} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
      {reason === null ? (
        <div className="btnrow">
          {email && mailbox ? <button type="button" className="btn btn-primary" disabled={busy || incomplete} onClick={() => send.mutate()}>{send.isPending ? 'Wysyłam…' : 'Wyślij'}</button>
            : <button type="button" className={`btn${opened ? '' : ' btn-primary'}`} disabled={busy || incomplete} onClick={openLink}>{email ? 'Otwórz w swojej poczcie' : 'Otwórz w telefonie'}</button>}
          {opened ? <button type="button" className="btn btn-primary" disabled={busy || incomplete} onClick={() => decide.mutate({ id: m.id, action: 'sent_by_hand', patch: { to, body, ...(email ? { subject } : {}) } })}>Wysłane — zapisz w historii</button> : null}
          <button type="button" className="btn" disabled={busy} onClick={() => setReason('')}>Odrzuć</button>
        </div>
      ) : (
        <>
          <Field label="Dlaczego? (Clawbot to przeczyta i poprawi się następnym razem)"><input value={reason} maxLength={1000} autoFocus onChange={(e) => setReason(e.target.value)} /></Field>
          <div className="btnrow"><button type="button" className="btn btn-danger" disabled={busy} onClick={() => decide.mutate({ id: m.id, action: 'reject', patch: { reason } })}>Odrzuć szkic</button><button type="button" className="btn" onClick={() => setReason(null)}>Anuluj</button></div>
        </>
      )}
    </article>
  );
}

function Answer({ m }: { m: Message }) {
  const decide = useDecide();
  return (
    <article className="msg">
      <h3><Link to={`/lead/${m.entryId}`}>{m.entryName ?? `#${m.entryId}`}</Link>{m.miasto ? <span className="muted"> · {m.miasto}</span> : null}</h3>
      <p className="muted">{fmtDateTime(m.createdAt)} · {m.from} · {m.subject}</p>
      <p className="msg-body">{m.body}</p>
      <div className="btnrow"><button type="button" className="btn" disabled={decide.isPending} onClick={() => decide.mutate({ id: m.id, action: 'handled' })}>Załatwione, bot ma nie odpisywać</button></div>
    </article>
  );
}

function History() {
  const [page, setPage] = useState(0);
  const ref = useRefData().data ?? null;
  const decide = useDecide();
  const q = useQuery({ queryKey: ['bot', 'messages', page], queryFn: () => rpc('messages_list', { p_entry_id: null, p_offset: page * PAGE, p_limit: PAGE }) });
  const rows = q.data ?? [];
  return (
    <section className="panel" aria-labelledby="bh-h">
      <h2 id="bh-h">Wszystkie wiadomości</h2>
      {q.isError ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.isPending ? <Spinner /> : rows.length === 0 ? <Empty title="Nie ma jeszcze wiadomości." /> : (
        <div className="table-wrap"><table className="grid small">
          <thead><tr><th>Kiedy</th><th>Lead</th><th>Wiadomość</th><th>Stan</th></tr></thead>
          <tbody>{rows.map((m) => (
            <tr key={m.id}>
              <td>{fmtDateTime(m.sentAt ?? m.createdAt)}</td>
              <td><Link to={`/lead/${m.entryId}`}>{m.entryName ?? `#${m.entryId}`}</Link></td>
              <td><details><summary>{m.direction === 'in' ? '← ' : '→ '}{m.subject ?? m.body.slice(0, 80)}</summary><p className="muted">{m.direction === 'in' ? `od ${m.from ?? '?'}` : `do ${m.to ?? '?'}`}</p><p className="msg-body">{m.body}</p></details></td>
              <td>{m.tag === 'auto_reply' ? 'automatyczna odpowiedź' : m.tag === 'bounce' ? 'zwrot' : STATUS_PL[m.status]}{m.direction === 'out' && m.status === 'sent' ? <span className="muted"> · {m.auto ? 'bot, sam' : `zatwierdził(a) ${memberName(ref, m.decidedBy)}`}</span> : null}{m.error ? <span className="muted"> · {mailErrorText(m.error)}</span> : null}
                {m.status === 'handled' && m.tag === null ? <> <button type="button" className="link" disabled={decide.isPending} onClick={() => decide.mutate({ id: m.id, action: 'reopen' })}>Przywróć</button></> : null}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {page > 0 || rows.length === PAGE ? <div className="btnrow"><button type="button" className="btn btn-sm" disabled={page === 0} onClick={() => setPage(page - 1)}>‹ Nowsze</button><button type="button" className="btn btn-sm" disabled={rows.length < PAGE} onClick={() => setPage(page + 1)}>Starsze ›</button></div> : null}
    </section>
  );
}
