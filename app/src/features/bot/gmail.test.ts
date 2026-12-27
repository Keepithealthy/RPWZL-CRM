// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decrypt, encodeHeader, encrypt, mime, parseMessage, sendClaimed, syncMailbox, withoutQuote, type GmailMessage } from '../../../api/_gmail';
import type { MailOut } from '../../lib/contract';
import type { Rpc } from '../../../api/_shared';

const mail = (o: Partial<MailOut> = {}): MailOut => ({ id: 7, to: 'a@b.example', subject: 'Współpraca', body: 'Dzień dobry\nTest', fromName: 'Zespół', threadId: null, inReplyTo: null, replyGmailId: null, auto: false, followUp: false, ...o });
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const decodeWord = (s: string) => s.split(/\r\n /).map((w) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(w)![1]!, 'base64').toString()).join('');
const message = (o: { headers?: Record<string, string>; text?: string; html?: string; labels?: string[]; file?: string } = {}): GmailMessage => ({
  id: 'g1', threadId: 't1', labelIds: o.labels ?? ['INBOX'], internalDate: '1798000000000',
  payload: {
    mimeType: 'multipart/mixed',
    headers: Object.entries({ From: 'Jan Testowy <Jan@Lead.example>', To: 'handel@firma.example', Subject: 'Re: Oferta', 'Message-ID': '<x@lead>', ...o.headers }).map(([name, value]) => ({ name, value })),
    parts: [
      ...(o.text === undefined ? [] : [{ mimeType: 'text/plain', body: { data: b64(o.text) } }]),
      ...(o.html === undefined ? [] : [{ mimeType: 'text/html', body: { data: b64(o.html) } }]),
      ...(o.file ? [{ mimeType: 'application/pdf', filename: o.file, body: {} }] : []),
    ],
  },
});

beforeEach(() => { vi.stubEnv('RPWZL_CRM_GOOGLE_CLIENT_ID', 'id'); vi.stubEnv('RPWZL_CRM_GOOGLE_CLIENT_SECRET', 'secret'); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('writing', () => {
  it('encodes Polish headers in short words that never split a letter', () => {
    const long = 'Zażółć gęślą jaźń '.repeat(12).trim();
    expect(decodeWord(encodeHeader(long))).toBe(long);
    expect(encodeHeader(long).split('\r\n ').every((w) => w.length <= 75)).toBe(true);
    expect(encodeHeader('Plain')).toBe('Plain');
  });
  it('lets nobody add a header through the text', () => {
    const head = mime(mail({ to: 'a@b.example\r\nBcc: x@y.example', subject: 'A\r\nBcc: x@y.example', inReplyTo: '<a>\r\nBcc: x' }), 'ja@firma.example').split('\r\n\r\n')[0]!;
    expect(head.split('\r\n').some((l) => /^(bcc|in-reply-to)/i.test(l))).toBe(false);
  });
  it('writes the body, the sender and the conversation', () => {
    const [head, body] = mime(mail({ inReplyTo: '<x@lead>' }), 'ja@firma.example').split('\r\n\r\n') as [string, string];
    expect(Buffer.from(body, 'base64').toString()).toBe('Dzień dobry\r\nTest');
    expect(head).toMatch(/From: =\?UTF-8\?B\?\S+\?= <ja@firma\.example>/);
    expect(head).toContain('In-Reply-To: <x@lead>\r\nReferences: <x@lead>\r\nX-RPWZL-CRM: 7');
  });
  it('keeps the token readable only with the client secret', () => {
    const enc = encrypt('refresh');
    expect(enc).not.toContain('refresh');
    expect(decrypt(enc)).toBe('refresh');
    vi.stubEnv('RPWZL_CRM_GOOGLE_CLIENT_SECRET', 'other');
    expect(() => decrypt(enc)).toThrow('google_revoked');
  });
});

describe('reading', () => {
  it.each([
    ['Tak, proszę.\n\nW dniu śr., 23 gru 2026 o 10:00 Zespół <a@b.example> napisał(a):\n> Oferta', 'Tak, proszę.'],
    ['Tak.\r\n\r\nśr., 23 gru 2026 o 10:00 Zespół <a@b.example> napisał(a):\r\n\r\n> Oferta', 'Tak.'],
    ['Yes.\n\nOn Wed, Dec 23, 2026 at 10:00 AM Team\n<a@b.example> wrote:\n> Offer', 'Yes.'],
    ['Zgoda\n\n-----Original Message-----\nFrom: A', 'Zgoda'],
    ['Zgoda\n\nOd: Zespół\nWysłano: środa\nDo: Jan\nTemat: Oferta', 'Zgoda'],
    ['W dniu jutrzejszym zadzwonię.\nOd: poniedziałku jestem na urlopie', 'W dniu jutrzejszym zadzwonię.\nOd: poniedziałku jestem na urlopie'],
    ['> tylko cytat', '> tylko cytat'],
  ])('drops the quoted message: %j', (text, out) => { expect(withoutQuote(text)).toBe(out); });

  it('reads sender, text and attachments', () => {
    expect(parseMessage(message({ text: 'Dobrze', file: 'cennik.pdf' }), 'handel@firma.example')).toMatchObject({ from: 'jan@lead.example', to: 'handel@firma.example', rfcId: '<x@lead>', body: 'Dobrze\n\n[Załączniki: cennik.pdf]', tag: null, own: false });
  });
  it('turns HTML into text', () => {
    expect(parseMessage(message({ html: '<style>x{}</style><p>Ala &amp; kot</p><p>&#321;&oacute;d&#378;</p><blockquote>stare</blockquote>' }), 'h@f.example')!.body).toBe('Ala & kot\nŁ&oacute;dź');
  });
  it('recognizes bounces, automatic answers, own messages, drafts and what the CRM sent', () => {
    const tag = (headers: Record<string, string>) => parseMessage(message({ text: 'x', headers }), 'h@f.example')?.tag;
    expect(tag({ From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' })).toBe('bounce');
    expect(tag({ 'Auto-Submitted': 'auto-replied' })).toBe('auto_reply');
    expect(tag({ 'Auto-Submitted': 'no' })).toBe(null);
    expect(parseMessage(message({ text: 'x', labels: ['SENT'] }), 'h@f.example')!.own).toBe(true);
    expect(parseMessage(message({ text: 'x', labels: ['DRAFT'] }), 'h@f.example')).toBe(null);
    expect(parseMessage(message({ text: 'x', headers: { 'X-RPWZL-CRM': '3' } }), 'h@f.example')).toBe(null);
  });
});

/** A fake database and a fake Google; `gmail` answers by path. */
function world(gmail: (path: string, body: unknown) => Response | Promise<Response>, box: Record<string, unknown> | null = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rpc = (async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    if (name === 'mailbox_use') return box && { address: 'h@f.example', tokenEnc: encrypt(`r${Math.random()}`), since: '2026-12-23T10:00:00Z', now: '2026-12-23T11:00:00Z', ...box };
    if (name === 'mail_unknown') return (args.p_items as Array<{ id: string }>).map((i) => i.id);
    return name === 'mail_in' ? { added: (args.p_rows as unknown[]).length } : { ok: true };
  }) as unknown as Rpc;
  vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
    const url = new URL(u);
    if (url.pathname === '/token') return Response.json({ access_token: 'at', expires_in: 3600 });
    return gmail(url.pathname.split('/me/')[1]! + url.search, init?.body ? JSON.parse(String(init.body)) : null);
  }));
  return { rpc, calls };
}

describe('sending', () => {
  const done = (calls: Array<[string, Record<string, unknown>]>) => calls.filter(([n]) => n === 'message_done').map(([, a]) => a);
  it('records what Gmail accepted', async () => {
    const w = world(() => Response.json({ id: 'g9', threadId: 't9' }));
    expect(await sendClaimed(w.rpc, mail())).toEqual({ result: 'sent' });
    expect(done(w.calls)).toEqual([{ p_id: 7, p_gmail_id: 'g9', p_thread_id: 't9', p_error: null }]);
  });
  it('fails for sure when Gmail refuses', async () => {
    const w = world(() => Response.json({}, { status: 400 }));
    expect(await sendClaimed(w.rpc, mail())).toEqual({ result: 'failed', error: 'gmail_400' });
    expect(done(w.calls)).toHaveLength(1);
  });
  it('never repeats a send whose result is unknown', async () => {
    for (const broken of [() => Response.json({}, { status: 503 }), () => Promise.reject(new TypeError('network'))]) {
      const w = world(broken);
      expect((await sendClaimed(w.rpc, mail())).result).toBe('unknown');
      expect(done(w.calls)).toEqual([]);
    }
  });
  it('sends an automatic answer only to the last message of the conversation', async () => {
    const paths: string[] = [];
    const from = (value: string) => ({ headers: [{ name: 'From', value }] });
    const thread = (last: string, sender = 'Jan <A@b.example>', ours = ['SENT']) => (p: string) => {
      paths.push(p);
      return Response.json(p.startsWith('threads/') ? { messages: [{ id: 'g1', labelIds: ours }, { id: last, payload: from(sender) }, { id: 'd', labelIds: ['DRAFT'] }] } : { id: 'g9', threadId: 't1' });
    };
    const auto = mail({ auto: true, threadId: 't1', replyGmailId: 'g2' });
    expect(await sendClaimed(world(thread('g3')).rpc, auto)).toEqual({ result: 'failed', error: 'newer_message' });
    expect(await sendClaimed(world(thread('g2', 'obcy@x.example')).rpc, auto)).toEqual({ result: 'failed', error: 'not_a_reply' });
    expect(await sendClaimed(world(thread('g2', undefined, [])).rpc, auto)).toEqual({ result: 'failed', error: 'not_a_reply' });
    expect(paths.some((p) => p.includes('send'))).toBe(false);
    expect(await sendClaimed(world(thread('g2')).rpc, auto)).toEqual({ result: 'sent' });
  });
  it('stops a reminder approved by a person when the lead has answered and the CRM has not read it yet', async () => {
    const paths: string[] = [];
    const thread = (last: string[]) => (p: string) => {
      paths.push(p);
      if (p.startsWith('threads/')) return Response.json({ messages: [{ id: 'g1', labelIds: ['SENT'] }, { id: 'g2', labelIds: last }] });
      return Response.json(p.startsWith('messages/g1') ? { id: 'g1', payload: { headers: [] } } : { id: 'g9', threadId: 't1' });
    };
    const follow = mail({ followUp: true, threadId: 't1', replyGmailId: 'g1' });
    expect(await sendClaimed(world(thread(['INBOX'])).rpc, follow)).toEqual({ result: 'failed', error: 'newer_message' });
    expect(paths.some((p) => p.includes('send'))).toBe(false);
    expect(await sendClaimed(world(thread(['SENT'])).rpc, follow)).toEqual({ result: 'sent' });
  });
  it('sends a follow-up only after our own last e-mail, as an answer to it', async () => {
    let raw = '';
    const thread = (labels: string[], to = 'Jan <A@b.example>') => (p: string, body: unknown) => {
      if (p.startsWith('threads/')) return Response.json({ messages: [{ id: 'g1', labelIds: labels, payload: { headers: [{ name: 'To', value: to }] } }] });
      if (p.startsWith('messages/g1')) return Response.json({ id: 'g1', payload: { headers: [{ name: 'Message-ID', value: '<our@mail.gmail.com>' }] } });
      raw = Buffer.from((body as { raw: string }).raw, 'base64url').toString();
      return Response.json({ id: 'g9', threadId: 't1' });
    };
    const follow = mail({ auto: true, followUp: true, threadId: 't1', replyGmailId: 'g1' });
    expect(await sendClaimed(world(thread(['INBOX'])).rpc, follow)).toEqual({ result: 'failed', error: 'not_a_reply' });
    expect(await sendClaimed(world(thread(['SENT'], 'obcy@x.example')).rpc, follow)).toEqual({ result: 'failed', error: 'not_a_reply' });
    expect(raw).toBe('');
    expect(await sendClaimed(world(thread(['SENT'])).rpc, follow)).toEqual({ result: 'sent' });
    expect(raw).toContain('In-Reply-To: <our@mail.gmail.com>');
  });
});

describe('syncMailbox', () => {
  it('stores new messages, the oldest first, and remembers how far it read', async () => {
    const w = world((p) => (p.startsWith('messages?') ? Response.json({ messages: [{ id: 'new', threadId: 't' }, { id: 'old', threadId: 't' }] })
      : Response.json({ ...message({ text: p.includes('old') ? 'pierwsza' : 'druga' }), internalDate: p.includes('old') ? '1000' : '2000' })));
    expect(await syncMailbox(w.rpc)).toEqual({ added: 2 });
    const [, args] = w.calls.at(-1)!;
    expect((args.p_rows as Array<{ body: string }>).map((r) => r.body)).toEqual(['pierwsza', 'druga']);
    expect(args).toMatchObject({ p_until: '2026-12-23T11:00:00Z', p_error: null });
  });
  it('does nothing when somebody looked a moment ago, and reports a failure', async () => {
    expect(await syncMailbox(world(() => Response.json({}), null).rpc)).toEqual({ added: 0 });
    const w = world(() => Response.json({}, { status: 401 }));
    await expect(syncMailbox(w.rpc)).rejects.toThrow('gmail_401');
    expect(w.calls.at(-1)).toEqual(['mail_in', { p_rows: [], p_until: null, p_error: 'gmail_401' }]);
  });
});
