import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { POST as claude } from '../api/claude';
import { encrypt } from '../api/_gmail';
import { POST as mail } from '../api/mail';
import { POST as mcp } from '../api/mcp';
import { LOCAL_PASSWORD, LOCAL_URL } from './global-setup';
import { LOCAL_PUBLISHABLE_KEY, MEMBER, OWNER, recordedLinks, rpcAs, signIn } from './helpers';

// The real server functions run here against the local database; Google is a local imitation, so no message leaves this computer.
const BOT = 'bot@example.test';
const MAILBOX = 'handel@firma.example';
interface Stored { id: string; threadId: string; labelIds: string[]; internalDate: string; payload: { headers: Array<{ name: string; value: string }>; mimeType: string; body: { data: string } } }
const box: Stored[] = [];
let server: Server;

function store(threadId: string | undefined, headers: Record<string, string>, text: string, own: boolean): Stored {
  const id = `g${box.length + 1}`;
  const m = { id, threadId: threadId ?? `t${id}`, labelIds: [own ? 'SENT' : 'INBOX'], internalDate: String(Date.now()), payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })), mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') } } };
  box.push(m);
  return m;
}
const sentTexts = () => box.filter((m) => m.labelIds.includes('SENT')).map((m) => Buffer.from(m.payload.body.data, 'base64url').toString());

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const reply = (o: unknown, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
      const path = url.pathname.split('/me/')[1] ?? url.pathname;
      if (path === '/token') return reply({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly' });
      if (path === '/revoke') return reply({});
      if (path === 'profile') return reply({ emailAddress: MAILBOX });
      if (path === 'messages/send') {
        const { raw, threadId } = JSON.parse(body) as { raw: string; threadId?: string };
        const [head, text] = Buffer.from(raw, 'base64url').toString().split('\r\n\r\n') as [string, string];
        const headers = Object.fromEntries(head.split(/\r\n(?! )/).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
        const m = store(threadId, headers, Buffer.from(text, 'base64').toString(), true);
        return reply({ id: m.id, threadId: m.threadId });
      }
      if (path === 'messages') return reply({ messages: [...box].reverse().map(({ id, threadId }) => ({ id, threadId })) });
      if (path.startsWith('threads/')) return reply({ messages: box.filter((m) => m.threadId === path.split('/')[1]) });
      return reply(box.find((m) => m.id === path.split('/')[1]) ?? {});
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  process.env.RPWZL_CRM_GOOGLE_TEST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.RPWZL_CRM_GOOGLE_CLIENT_ID = 'test-client';
  process.env.RPWZL_CRM_GOOGLE_CLIENT_SECRET = 'test-secret';
  process.env.VITE_SUPABASE_URL = LOCAL_URL;
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = LOCAL_PUBLISHABLE_KEY;
});
test.afterAll(() => { server.close(); });

async function serveFunctions(page: Page) {
  for (const [name, fn] of [['mail', mail], ['claude', claude]] as const) {
    await page.route(`**/api/${name}`, async (route) => {
      const r = route.request();
      const res = await fn(new Request(r.url(), { method: 'POST', headers: { authorization: r.headers().authorization ?? '' }, body: r.postData() }));
      await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
    });
  }
}
/** One tool call, as OpenClaw would make it. */
async function bot(name: string, args: Record<string, unknown> = {}) {
  const res = await mcp(new Request('http://x/api/mcp', { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${BOT}:${LOCAL_PASSWORD}`).toString('base64')}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }));
  const { result } = (await res.json()) as { result: { isError: boolean; content: [{ text: string }] } };
  return { isError: result.isError, text: result.content[0].text, data: result.isError ? null : (JSON.parse(result.content[0].text) as Record<string, unknown>) };
}

test('Clawbot works on its list; a person approves the first e-mail; it answers the reply by itself', async ({ page }) => {
  await serveFunctions(page);
  await signIn(page);

  // the owner adds the account, a list and switches the bot on
  await page.goto('/uzytkownicy');
  await page.getByRole('button', { name: 'Dodaj użytkownika' }).click();
  await page.getByLabel(/^E-mail/).fill(BOT);
  await page.getByLabel('Imię i nazwisko').fill('Clawbot');
  await page.getByLabel('Rola').selectOption('bot');
  await page.getByRole('button', { name: 'Zapisz' }).click();
  await expect(page.getByRole('cell', { name: 'bot (Clawbot)' })).toBeVisible();
  const found = (await rpcAs(OWNER, 'leads_search', { p_filter: {}, p_sort: null, p_offset: 0, p_limit: 2 })).body as { rows: Array<{ id: number; name: string }> };
  const [lead, second] = found.rows as [{ id: number; name: string }, { id: number; name: string }];
  for (const [l, value] of [[lead, 'jan@lead.example'], [second, '600 700 800']] as const) {
    await rpcAs(OWNER, 'contact_upsert', { p_entry_id: l.id, p_contact: { kind: value.includes('@') ? 'email' : 'phone', value, isPrimary: true } });
  }
  const { id: listId } = (await rpcAs(OWNER, 'list_upsert', { p_list: { name: 'Clawbot e2e' } })).body as { id: number };
  expect((await rpcAs(OWNER, 'leads_bulk', { p_target: { entryIds: [lead.id, second.id] }, p_action: { action: 'add_to_list', listId } })).body).toEqual({ affected: 2 });

  expect((await bot('crm_status')).text).toContain('bot_off');
  await page.goto('/ustawienia');
  await page.getByLabel(/Lista leadów, na których pracuje/).selectOption({ label: 'Clawbot e2e (2)' });
  await page.getByLabel(/Zasady dla Clawbota/).fill('Pisz krótko.');
  await page.getByLabel('Podpis pod e-mailem').fill('Zespół Testowy');
  await page.getByLabel(/Sam wysyła od godziny/).fill('0');
  await page.getByLabel(/^do godziny/).fill('24');
  await page.getByLabel(/tylko od poniedziałku/).uncheck();
  await page.getByRole('button', { name: 'Zapisz ustawienia Clawbota' }).click();
  await expect(page.getByText('Zapisano ustawienia Clawbota')).toBeVisible();
  await page.getByRole('button', { name: 'Włącz Clawbota' }).click();
  await expect(page.getByRole('button', { name: 'Wyłącz Clawbota' })).toBeVisible();

  // the mailbox: Google's consent page is skipped, the way back is real
  await page.route('https://accounts.google.com/**', async (route) => {
    const u = new URL(route.request().url());
    await route.fulfill({ status: 302, headers: { location: `${u.searchParams.get('redirect_uri')!}?code=c&state=${u.searchParams.get('state')!}` } });
  });
  await page.getByRole('button', { name: 'Połącz skrzynkę Google' }).click();
  await expect(page.getByText(`Połączona: ${MAILBOX}`)).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  if (process.env.SHOT) await page.locator('#clawbot').screenshot({ path: `${process.env.SHOT}/bot-settings.png` });

  // the bot reads and writes
  expect(((await bot('crm_status')).data as unknown as { rules: string }).rules).toBe('Pisz krótko.');
  expect((await bot('search_leads')).data!.leads).toHaveLength(2);
  expect((await bot('get_lead', { leadId: lead.id })).text).toContain('jan@lead.example');
  expect((await bot('add_note', { leadId: lead.id, text: 'Notatka Clawbota' })).isError).toBe(false);
  expect((await bot('add_task', { leadId: lead.id, title: 'Zadzwonić', dueDate: '2030-01-10' })).isError).toBe(false);
  expect((await bot('write_message', { leadId: lead.id, kind: 'email', subject: 'Współpraca', body: 'Dzień dobry', note: 'Pierwszy kontakt' })).data).toMatchObject({ state: 'draft' });
  expect((await bot('write_message', { leadId: second.id, kind: 'sms', body: 'Dzień dobry SMS' })).data).toMatchObject({ state: 'draft' });
  expect(sentTexts()).toEqual([]);

  // a person corrects and sends
  await page.goto('/clawbot');
  const draft = page.getByRole('article', { name: `Szkic: ${lead.name}`, exact: true });
  await expect(draft).toContainText('Clawbot: Pierwszy kontakt');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/bot-screen.png`, fullPage: true });
  await draft.getByLabel('Treść').fill('Dzień dobry, piszę w sprawie współpracy.');
  await draft.getByRole('button', { name: 'Wyślij' }).click();
  await expect(page.getByText('E-mail wysłany')).toBeVisible();
  expect(sentTexts()).toEqual(['Dzień dobry, piszę w sprawie współpracy.\r\n\r\nZespół Testowy']);
  const sms = page.getByRole('article', { name: `Szkic: ${second.name}`, exact: true });
  await sms.getByRole('button', { name: 'Otwórz w telefonie' }).click();
  expect((await recordedLinks(page)).at(-1)).toMatch(/^sms:\+48600700800\?body=/);
  await sms.getByRole('button', { name: 'Wysłane — zapisz w historii' }).click();
  await expect(sms).toBeHidden();

  // the lead answers; the bot reads it and answers without a person
  store(box[0]!.threadId, { From: 'Jan <jan@lead.example>', To: MAILBOX, Subject: 'Re: Współpraca', 'Message-ID': '<odp@lead.example>' }, 'Proszę o szczegóły.\n\n> Dzień dobry', false);
  // the database allows one look a minute; connecting again resets that
  await page.goto('/leady');
  await rpcAs(OWNER, 'mailbox_set', { p_address: MAILBOX, p_token_enc: encrypt('rt') });
  const waiting = (await bot('read_inbox')).data!.waiting as Array<{ messageId: number; message: { body: string } }>;
  expect(waiting).toHaveLength(1);
  expect(waiting[0]!.message.body).toBe('Proszę o szczegóły.');
  expect((await bot('write_message', { leadId: lead.id, kind: 'email', replyTo: waiting[0]!.messageId, body: 'Oto szczegóły.' })).data).toMatchObject({ state: 'sent' });
  expect(box.at(-1)!.threadId).toBe(box[0]!.threadId);
  expect(box.at(-1)!.payload.headers).toContainEqual({ name: 'In-Reply-To', value: '<odp@lead.example>' });
  expect((await bot('read_inbox')).data!.waiting).toEqual([]);

  // everything is in the lead's history, signed
  await page.goto(`/lead/${lead.id}`);
  await expect(page.getByText('Oto szczegóły.').first()).toBeVisible();
  await expect(page.getByText('Notatka Clawbota').first()).toBeVisible();

  // a person writes again from the card: the same conversation, sent by the CRM and recorded by itself
  await page.getByRole('group', { name: 'Szybkie akcje' }).getByRole('button', { name: 'E-mail' }).click();
  const composer = page.getByRole('dialog');
  await expect(composer.getByLabel(/W tej samej rozmowie/)).toBeChecked();
  await expect(composer.getByLabel('Temat')).toHaveValue('Re: Współpraca');
  await composer.getByLabel(/Treść/).fill('Czy mogę pomóc?');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/composer.png` });
  await composer.getByRole('button', { name: 'Wyślij z CRM' }).click();
  await expect(page.getByText('E-mail wysłany i zapisany w historii')).toBeVisible();
  expect(box.at(-1)!.threadId).toBe(box[0]!.threadId);
  expect(sentTexts().at(-1)).toContain('Czy mogę pomóc?');
  await expect(page.getByText('Czy mogę pomóc?').first()).toBeVisible();

  // the switch stops the bot at once
  await rpcAs(OWNER, 'bot_config_set', { p_config: { enabled: false } });
  expect((await bot('add_note', { leadId: lead.id, text: 'x' })).text).toContain('bot_off');
});

test('the bot account cannot be used as a person, nor a person as the bot', async ({ page }) => {
  expect((await rpcAs(BOT, 'leads_search', { p_filter: {}, p_sort: null, p_offset: 0, p_limit: 1 })).body).toMatchObject({ code: 'CR403', message: 'bot_account' });
  expect((await rpcAs(MEMBER, 'bot_status')).body).toMatchObject({ code: 'CR403', message: 'bot_only' });
  await page.goto('/');
  await page.getByLabel('E-mail').fill(BOT);
  await page.getByLabel('Hasło').fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await expect(page.getByText(/To jest konto Clawbota/)).toBeVisible();
});

test('the owner changes the model and the rules of Claude', async ({ page }) => {
  await rpcAs(OWNER, 'ai_threshold_set', { p_value: 95 });
  await signIn(page);
  await page.goto('/ustawienia');
  const panel = page.locator('#claude');
  await panel.getByLabel(/^Model/).selectOption('claude-sonnet-5-6');
  await panel.getByLabel(/Dokładność/).selectOption('high');
  await panel.getByLabel(/Twoje zasady/).fill('Apteki odrzucaj.');
  await panel.getByText('Pokaż całą instrukcję').click();
  await expect(panel.locator('pre')).toContainText('Apteki odrzucaj.');
  if (process.env.SHOT) await panel.screenshot({ path: `${process.env.SHOT}/claude-settings.png` });
  await panel.getByRole('button', { name: 'Zapisz ustawienia Claude' }).click();
  await page.getByRole('dialog', { name: 'Potwierdź' }).getByRole('button', { name: 'Zapisz' }).click(); // automatic approval goes off
  await expect(page.getByText('Zapisano ustawienia Claude')).toBeVisible();
  expect((await rpcAs(OWNER, 'ai_config_get')).body).toMatchObject({ config: { model: 'claude-sonnet-5-6', effort: 'high', rules: 'Apteki odrzucaj.' } });
  expect((await rpcAs(OWNER, 'ai_status')).body).toMatchObject({ threshold: null, model: 'claude-sonnet-5-6' });
  await rpcAs(OWNER, 'ai_config_set', { p_config: { model: 'claude-opus-5-6', effort: 'medium', trialItems: 200, rules: '' } });
});

test('the notice about old data can be closed and stays closed', async ({ page }) => {
  const ref = (await rpcAs(OWNER, 'ref_data')).body as { lastImport: Record<string, unknown> };
  ref.lastImport.reportDate = '2020-01-01';
  await page.route('**/rest/v1/rpc/ref_data', (route) => route.fulfill({ json: ref, headers: { 'access-control-allow-origin': '*' } }));
  await signIn(page);
  await page.getByRole('button', { name: 'Zamknij komunikat' }).click();
  await expect(page.getByText(/Dane z rejestru są starsze/)).toBeHidden();
  await page.reload();
  await expect(page.getByText('Dane z rejestru: stan na 1.01.2020').or(page.getByText('Dane z rejestru: stan na 01.01.2020'))).toBeVisible();
  await expect(page.getByText(/Dane z rejestru są starsze/)).toBeHidden();
});
