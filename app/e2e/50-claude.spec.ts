import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { POST } from '../api/claude';
import { LOCAL_URL } from './global-setup';
import { LOCAL_PUBLISHABLE_KEY, MEMBER, OWNER, rpcAs, signIn } from './helpers';

// The real server function runs here against the local database; only the Claude API is a local imitation, so nothing is spent.
type Item = { item: number; question: string };
const batches = new Map<string, Array<{ custom_id: string; params: { messages: Array<{ content: string }> } }>>();
let ready = false;
let server: Server;

function answer(i: Item) {
  const o = { item: i.item, reason: 'Odpowiedź testowa.', network_name: null as string | null, fixed_email: null };
  if (i.question === 'same_nip') return { ...o, verdict: 'reject', confidence: 96 };
  if (i.question === 'network') return { ...o, verdict: 'accept', confidence: 92, network_name: 'Sieć z testu Claude' };
  if (i.question === 'record') return { ...o, verdict: 'accept', confidence: 97 };
  return { ...o, verdict: 'unsure', confidence: 40 };
}

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const [, id, results] = /batches(?:\/([^/?]+))?(\/results)?/.exec(req.url ?? '') ?? [];
      if (results) {
        res.setHeader('content-type', 'application/x-jsonl');
        res.end((batches.get(id!) ?? []).map((r) => JSON.stringify({
          custom_id: r.custom_id,
          result: { type: 'succeeded', message: { stop_reason: 'end_turn', usage: { input_tokens: 4000, output_tokens: 1500 }, content: [{ type: 'text', text: JSON.stringify({ results: (JSON.parse(r.params.messages[0]!.content) as { items: Item[] }).items.map(answer) }) }] } },
        })).join('\n'));
        return;
      }
      const key = id ?? `msgbatch_${batches.size + 1}`;
      if (!id) batches.set(key, (JSON.parse(body) as { requests: never }).requests);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: key, processing_status: id && ready ? 'ended' : 'in_progress', results_url: `${url}/v1/messages/batches/${key}/results` }));
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.RPWZL_CRM_CLAUDE_API_KEY = 'test-key';
  process.env.VITE_SUPABASE_URL = LOCAL_URL;
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = LOCAL_PUBLISHABLE_KEY;
});
test.afterAll(() => { server.close(); });

async function serveFunction(page: Page) {
  await page.route('**/api/claude', async (route) => {
    const r = route.request();
    const res = await POST(new Request(r.url(), { method: 'POST', headers: { authorization: r.headers().authorization ?? '' }, body: r.postData() }));
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
  });
}
const summary = async () => (await rpcAs(OWNER, 'val_summary', { p_filter: null })).body as { queues: Record<'accounts' | 'networks', { open: number }>; records: { doSprawdzenia: number } };

test('Claude assesses, approves only what the owner allows, and can be undone', async ({ page }) => {
  await serveFunction(page);
  await signIn(page);
  await page.goto('/walidacja');
  const before = await summary();

  await page.getByRole('button', { name: /Zrób próbę na \d+ pozycjach/ }).click();
  await page.getByRole('button', { name: 'Wyślij' }).click();
  await expect(page.getByText(/Claude ocenia \d+ pozycji/)).toBeVisible();
  expect(await summary()).toEqual(before);

  // the answers arrive while nobody watches; the next visit collects them and approves nothing
  ready = true;
  await page.reload();
  await expect(page.getByText(/Czeka na decyzję:/)).toBeVisible();
  await expect(page.getByText(/Claude ocenia/)).toBeHidden();
  expect(await summary()).toEqual(before);
  await expect(page.getByRole('note', { name: 'Ocena Claude' }).first()).toBeVisible();

  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/claude1.png`, fullPage: true });
  await page.getByLabel('Zatwierdzaj automatycznie').selectOption('90');
  await page.getByRole('button', { name: 'Zatwierdź', exact: true }).click();
  await expect(page.getByText(/Claude zatwierdził: \d+/)).toBeVisible();
  const after = await summary();
  expect(after.queues.networks.open).toBeLessThan(before.queues.networks.open);
  expect(after.records.doSprawdzenia).toBeLessThan(before.records.doSprawdzenia);

  // undo one network decision
  await page.getByRole('tab', { name: /Sieci i duplikaty/ }).click();
  await page.locator('.val-toolbar').getByLabel('Ocena Claude').selectOption('applied');
  const card = page.locator('article.val-card').first();
  await expect(card).toContainText('Zdecydował Claude');
  await card.getByRole('button', { name: 'Cofnij decyzję Claude' }).click();
  await expect(page.getByText('Cofnięto decyzję Claude — pozycja wróciła do otwartych')).toBeVisible();
  await expect.poll(async () => (await summary()).queues.networks.open).toBeGreaterThan(after.queues.networks.open);

  // and one record
  await page.getByRole('tab', { name: /Rekordy/ }).click();
  if (process.env.SHOT) { await page.getByRole('button', { name: 'Cofnij decyzję Claude' }).first().waitFor(); await page.screenshot({ path: `${process.env.SHOT}/claude2.png`, fullPage: true }); }
  await page.getByRole('button', { name: 'Cofnij decyzję Claude' }).first().click();
  await expect.poll(async () => (await summary()).records.doSprawdzenia).toBe(after.records.doSprawdzenia + 1);
});

test('a team member cannot start an assessment', async () => {
  const token = await fetch(`${LOCAL_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: LOCAL_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: MEMBER, password: (await import('./global-setup')).LOCAL_PASSWORD }),
  }).then((r) => r.json() as Promise<{ access_token: string }>);
  const sent = batches.size;
  const res = await POST(new Request('http://x/api/claude', { method: 'POST', headers: { authorization: `Bearer ${token.access_token}` }, body: JSON.stringify({ action: 'start', trial: true }) }));
  expect(await res.json()).toMatchObject({ error: 'database', code: 'CR403' });
  expect(batches.size).toBe(sent);
});
