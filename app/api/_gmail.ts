// The Google mailbox behind Clawbot (CONTRACT 5b), used by api/mail.ts and api/mcp.ts. The refresh token is stored in the database
// encrypted with a key derived from the Google client secret, which only these functions have.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { MailInRow, MailOut } from '../src/lib/contract';
import { Refused, type Rpc } from './_shared.js';

export const SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'];
const CRM_HEADER = 'X-RPWZL-CRM'; // marks what the CRM itself has sent
const READ_AT_ONCE = 60; // messages read in one look; the next look continues

/** Tests set RPWZL_CRM_GOOGLE_TEST_URL to a local imitation. */
const base = (real: string): string => process.env.RPWZL_CRM_GOOGLE_TEST_URL ?? real;

function client(): { id: string; secret: string } {
  const id = process.env.RPWZL_CRM_GOOGLE_CLIENT_ID;
  const secret = process.env.RPWZL_CRM_GOOGLE_CLIENT_SECRET;
  if (!id || !secret) throw new Refused(500, 'google_not_configured');
  return { id, secret };
}

const cipherKey = (): Buffer => Buffer.from(hkdfSync('sha256', client().secret, 'rpwzl-crm', 'mailbox-token', 32));
export function encrypt(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cipherKey(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
export function decrypt(enc: string): string {
  const b = Buffer.from(enc, 'base64');
  try {
    const d = createDecipheriv('aes-256-gcm', cipherKey(), b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new Refused(400, 'google_revoked'); // the client secret has changed: connect the mailbox again
  }
}

/* ---- OAuth ---- */
export function consentUrl(redirectUri: string, state: string): string {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client().id, redirect_uri: redirectUri, state, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
  }).toString()}`;
}

interface TokenAnswer { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string }
async function tokenRequest(params: Record<string, string>): Promise<TokenAnswer> {
  const { id, secret } = client();
  const res = await fetch(`${base('https://oauth2.googleapis.com')}/token`, {
    method: 'POST', body: new URLSearchParams({ client_id: id, client_secret: secret, ...params }), signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Refused(502, 'google_unavailable'); });
  const body = (await res.json().catch(() => ({}))) as TokenAnswer;
  if (body.error === 'invalid_grant') throw new Refused(400, 'google_revoked');
  if (body.error === 'invalid_client' || body.error === 'unauthorized_client') throw new Refused(500, 'google_client');
  if (!res.ok || !body.access_token) throw new Refused(502, 'google_unavailable');
  return body;
}

export async function connect(code: string, redirectUri: string): Promise<{ address: string; tokenEnc: string }> {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const granted = (t.scope ?? '').split(' ');
  if (!t.refresh_token || !SCOPES.every((s) => granted.includes(s))) throw new Refused(400, 'google_scopes');
  const profile = await gmail<{ emailAddress: string }>(t.access_token!, 'profile');
  return { address: profile.emailAddress, tokenEnc: encrypt(t.refresh_token) };
}

/** Best effort: the CRM forgets the token whatever Google answers. */
export async function revoke(tokenEnc: string): Promise<void> {
  try {
    await fetch(`${base('https://oauth2.googleapis.com')}/revoke`, { method: 'POST', body: new URLSearchParams({ token: decrypt(tokenEnc) }), signal: AbortSignal.timeout(10_000) });
  } catch { /* see above */ }
}

const tokens = new Map<string, { token: string; until: number }>();
async function accessToken(tokenEnc: string): Promise<string> {
  const known = tokens.get(tokenEnc);
  if (known && known.until > Date.now()) return known.token;
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(tokenEnc) });
  tokens.clear();
  tokens.set(tokenEnc, { token: t.access_token!, until: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000 });
  return t.access_token!;
}

/* ---- Gmail API ---- */
/** Gmail said no: the request had no effect. Any other failure of a send leaves it unknown whether the message went out. */
class GmailRefused extends Error {
  constructor(readonly status: number) { super(`gmail_${status}`); }
}
async function gmail<T>(token: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base('https://gmail.googleapis.com')}/gmail/v1/users/me/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new GmailRefused(res.status);
  if (!res.ok) throw new Error(`gmail ${res.status}`);
  return (await res.json()) as T;
}

/* ---- writing ---- */
const oneLine = (s: string): string => s.replace(/[\r\n\0]+/g, ' ').trim();
/** RFC 2047, in pieces of at most 75 characters that never split a letter. */
export function encodeHeader(text: string): string {
  const s = oneLine(text);
  if (/^[\x20-\x7e]*$/.test(s) && !s.includes('=?')) return s;
  const parts: string[] = [];
  let part = '';
  for (const ch of s) {
    if (Buffer.byteLength(part + ch) > 45) { parts.push(part); part = ''; }
    part += ch;
  }
  parts.push(part);
  return parts.map((p) => `=?UTF-8?B?${Buffer.from(p).toString('base64')}?=`).join('\r\n ');
}
export function mime(m: MailOut, from: string): string {
  const reference = m.inReplyTo && /^<[^<>\s]+>$/.test(m.inReplyTo) ? m.inReplyTo : null;
  return [
    `From: ${m.fromName ? `${/^[\x20-\x7e]*$/.test(m.fromName) ? `"${oneLine(m.fromName).replace(/["\\]/g, '')}"` : encodeHeader(m.fromName)} <${oneLine(from)}>` : oneLine(from)}`,
    `To: ${oneLine(m.to)}`,
    `Subject: ${encodeHeader(m.subject)}`,
    ...(reference ? [`In-Reply-To: ${reference}`, `References: ${reference}`] : []),
    `${CRM_HEADER}: ${m.id}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    (Buffer.from(m.body.replace(/\r?\n/g, '\r\n')).toString('base64').match(/.{1,76}/g) ?? []).join('\r\n'),
  ].join('\r\n');
}

export type SendResult = 'sent' | 'failed' | 'unknown';
/**
 * Sends a claimed message and records the result. At most once: when Gmail's answer never came, the message stays "sending" and
 * only a person puts it back. `error` is a key the browser has a text for.
 */
export async function sendClaimed(rpc: Rpc, mail: MailOut): Promise<{ result: SendResult; error?: string }> {
  const failed = async (error: string) => {
    await rpc('message_done', { p_id: mail.id, p_gmail_id: null, p_thread_id: null, p_error: error });
    return { result: 'failed' as const, error };
  };
  let token: string;
  let address: string;
  let inReplyTo = mail.inReplyTo;
  try {
    const box = await rpc('mailbox_use', { p_sync: false });
    if (!box) return await failed('no_mailbox');
    address = box.address;
    token = await accessToken(box.tokenEnc);
    // The bot answers by itself only the newest message of a conversation we have written in, and only to its sender; a follow-up goes
    // only after our own newest message, to the same address. Gmail is asked, not the CRM's copy: the bot's own account may call the
    // RPC that stores messages.
    if (mail.auto && mail.threadId) {
      const thread = await gmail<{ messages?: GmailMessage[] }>(token, `threads/${encodeURIComponent(mail.threadId)}?format=metadata&metadataHeaders=From&metadataHeaders=To`);
      const messages = (thread.messages ?? []).filter((x) => !x.labelIds?.includes('DRAFT'));
      const last = messages.at(-1);
      if (last?.id !== mail.replyGmailId) return await failed('newer_message');
      const ours = mail.followUp ? last?.labelIds?.includes('SENT') : messages.some((x) => x.labelIds?.includes('SENT'));
      if (!ours || addressIn(last?.payload, mail.followUp ? 'to' : 'from') !== mail.to.toLowerCase()) return await failed('not_a_reply');
    }
    // a reminder must not reach somebody who has already answered: the CRM may not have read the answer yet
    if (mail.followUp && !mail.auto && mail.threadId) {
      const thread = await gmail<{ messages?: GmailMessage[] }>(token, `threads/${encodeURIComponent(mail.threadId)}?format=minimal`);
      const last = (thread.messages ?? []).filter((x) => !x.labelIds?.includes('DRAFT')).at(-1);
      if (last && !last.labelIds?.includes('SENT') && (await rpc('mail_unknown', { p_items: [{ id: last.id, threadId: mail.threadId }] })).length > 0) return await failed('newer_message');
    }
    // the CRM does not know the Message-ID Gmail gave to what it sent; without it the lead's mail program shows two conversations
    if (mail.followUp && mail.replyGmailId && !inReplyTo) {
      inReplyTo = header((await gmail<GmailMessage>(token, `messages/${encodeURIComponent(mail.replyGmailId)}?format=metadata&metadataHeaders=Message-ID`)).payload, 'message-id').trim() || null;
    }
  } catch (err) {
    // nothing has been sent yet
    return failed(err instanceof Refused ? err.key : err instanceof GmailRefused ? err.message : 'google_unavailable');
  }
  let sent: { id: string; threadId: string };
  try {
    sent = await gmail(token, 'messages/send', { raw: Buffer.from(mime({ ...mail, inReplyTo }, address)).toString('base64url'), ...(mail.threadId ? { threadId: mail.threadId } : {}) });
  } catch (err) {
    if (err instanceof GmailRefused) return failed(err.message);
    return { result: 'unknown', error: 'send_unknown' };
  }
  const done = () => rpc('message_done', { p_id: mail.id, p_gmail_id: sent.id, p_thread_id: sent.threadId, p_error: null });
  try {
    await done().catch(done);
  } catch {
    return { result: 'unknown', error: 'send_unknown' };
  }
  return { result: 'sent' };
}

/* ---- reading ---- */
interface Part { mimeType?: string; filename?: string; headers?: Array<{ name: string; value: string }>; body?: { data?: string }; parts?: Part[] }
export interface GmailMessage { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: Part }

const header = (p: Part | undefined, name: string): string => p?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';
const addressIn = (p: Part | undefined, name: string): string =>
  (/<([^<>\s]+@[^<>\s]+)>/.exec(header(p, name)) ?? /([^\s<>,"]+@[^\s<>,"]+)/.exec(header(p, name)))?.[1]?.toLowerCase() ?? '';
function decodeText(p: Part): string {
  const bytes = Buffer.from(p.body?.data ?? '', 'base64url');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const charset = /charset="?([^\s";]+)/i.exec(header(p, 'content-type'))?.[1] ?? 'iso-8859-2';
    try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder('iso-8859-2').decode(bytes); }
  }
}
const decodeWords = (s: string): string => s.replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (all, charset: string, enc: string, data: string) => {
  try {
    const bytes = enc.toLowerCase() === 'b' ? Buffer.from(data, 'base64')
      : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return new TextDecoder(charset).decode(bytes);
  } catch { return all; }
});
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const htmlText = (html: string): string => html
  .replace(/<(style|script|head|blockquote)\b[\s\S]*?<\/\1>/gi, '').replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) => {
    if (!e.startsWith('#')) return NAMED[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });

/** The new text of an answer: everything from the quoted earlier message on is dropped, unless nothing else is there. */
export function withoutQuote(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const at = lines.findIndex((l, i) => {
    const two = `${l} ${lines[i + 1] ?? ''}`.trim();
    return /^>/.test(l) || /^-{2,}\s*(original message|wiadomość oryginalna|oryginalna wiadomość|forwarded message)/i.test(l.trim())
      || (/^(w dniu|dnia|on|pon|wt|śr|czw|pt|sob|niedz)[\s.,]/i.test(l.trim()) && /(napisał|pisze|wrote|użytkownik)[^:]*:\s*$/i.test(/:\s*$/.test(l) ? l : two) && /\d/.test(two))
      || (/^(od|from):\s/i.test(l.trim()) && lines.slice(i + 1, i + 5).some((x) => /^(do|to|wysłano|sent|data|date):\s/i.test(x.trim())));
  });
  const kept = (at < 0 ? lines : lines.slice(0, at)).join('\n').trim();
  return (kept || text.trim()).replace(/\n{3,}/g, '\n\n');
}

export function parseMessage(m: GmailMessage, mailbox: string): MailInRow | null {
  const p = m.payload;
  if (!p || m.labelIds?.includes('DRAFT') || header(p, CRM_HEADER.toLowerCase()) !== '') return null;
  const flat: Part[] = [];
  const walk = (x: Part) => { flat.push(x); x.parts?.forEach(walk); };
  walk(p);
  const text = (type: string) => flat.filter((x) => x.mimeType === type && !x.filename && x.body?.data).map(decodeText).join('\n');
  const files = flat.map((x) => x.filename).filter(Boolean) as string[];
  const from = addressIn(p, 'from');
  const own = from === mailbox.toLowerCase() || Boolean(m.labelIds?.includes('SENT'));
  const auto = header(p, 'auto-submitted').trim().toLowerCase();
  const body = withoutQuote(text('text/plain').trim() || htmlText(text('text/html')));
  return {
    gmailId: m.id, threadId: m.threadId, rfcId: header(p, 'message-id').trim() || null, from, to: addressIn(p, 'to'), subject: decodeWords(header(p, 'subject')),
    body: [body.slice(0, 4500), files.length > 0 ? `[Załączniki: ${files.join(', ').slice(0, 400)}]` : ''].filter(Boolean).join('\n\n').replaceAll('\0', ''),
    at: new Date(Number(m.internalDate) || Date.now()).toISOString(), own,
    tag: /^(mailer-daemon|postmaster)@/.test(from) || /report-type="?delivery-status/i.test(header(p, 'content-type')) ? 'bounce'
      : (auto !== '' && !auto.startsWith('no')) || header(p, 'x-autoreply') !== '' || header(p, 'x-autorespond') !== '' || /auto_reply/i.test(header(p, 'precedence')) ? 'auto_reply' : null,
  };
}

/** Looks for answers in the CRM's conversations (at most once a minute, for all callers together). */
export async function syncMailbox(rpc: Rpc): Promise<{ added: number }> {
  const box = await rpc('mailbox_use', { p_sync: true });
  if (!box) return { added: 0 };
  try {
    const token = await accessToken(box.tokenEnc);
    const after = Math.floor(Date.parse(box.since) / 1000) - 600; // an overlap: what is stored already is skipped
    const found: Array<{ id: string; threadId: string }> = [];
    let page = '';
    do {
      const list = await gmail<{ messages?: typeof found; nextPageToken?: string }>(token, `messages?maxResults=500&q=${encodeURIComponent(`after:${after}`)}${page && `&pageToken=${encodeURIComponent(page)}`}`);
      found.push(...(list.messages ?? []));
      page = list.nextPageToken ?? '';
    } while (page && found.length < 20_000);
    const unknown: string[] = [];
    for (let i = 0; i < found.length; i += 1000) {
      unknown.push(...await rpc('mail_unknown', { p_items: found.slice(i, i + 1000).map(({ id, threadId }) => ({ id, threadId })) }));
    }
    const order = new Map(found.map((f, i) => [f.id, i])); // Gmail lists the newest first
    const ids = unknown.sort((a, b) => order.get(b)! - order.get(a)!).slice(0, READ_AT_ONCE);
    const read: GmailMessage[] = [];
    for (let i = 0; i < ids.length; i += 10) read.push(...await Promise.all(ids.slice(i, i + 10).map((id) => gmail<GmailMessage>(token, `messages/${encodeURIComponent(id)}?format=full`))));
    const rows = read.map((m) => parseMessage(m, box.address)).filter((r) => r !== null).sort((a, b) => a.at.localeCompare(b.at));
    return await rpc('mail_in', { p_rows: rows, p_until: unknown.length > ids.length ? null : box.now, p_error: null });
  } catch (err) {
    const key = err instanceof Refused ? err.key : err instanceof GmailRefused ? err.message : 'google_unavailable';
    if (key !== 'database') await rpc('mail_in', { p_rows: [], p_until: null, p_error: key });
    throw err instanceof Refused ? err : new Refused(502, key);
  }
}
