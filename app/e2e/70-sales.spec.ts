import { expect, test, type Page } from '@playwright/test';
import { OWNER, recordedLinks, rpcAs, signIn } from './helpers';

// Runs after 60-clawbot: the mailbox connected there stays, so it is disconnected first and e-mails go out through mailto links.
const shot = (page: Page, name: string) => (process.env.SHOT ? page.screenshot({ path: `${process.env.SHOT}/${name}.png`, fullPage: true }) : undefined);

test('the contact plan: start in bulk, work from Dziś, needs and offer, the funnel', async ({ page }) => {
  await rpcAs(OWNER, 'mailbox_set', { p_address: null, p_token_enc: null });
  const ref = (await rpcAs(OWNER, 'ref_data')).body as { settings: { plan: { steps: Array<{ templates: Record<string, string> }>; finish: unknown } } };
  await rpcAs(OWNER, 'template_upsert', { p_template: { kind: 'email', name: 'Plan e2e', subject: 'Pytanie do {{nazwa}}', body: 'Dzień dobry, piszę pierwszy raz.', active: true } });
  const plan = ref.settings.plan;
  plan.steps[0]!.templates = { any: 'Plan e2e' };
  expect((await rpcAs(OWNER, 'plan_set', { p_plan: plan })).status).toBe(200);
  const found = (await rpcAs(OWNER, 'leads_search', { p_filter: { q: 'Przychodnia Testowa 03' }, p_sort: null, p_offset: 0, p_limit: 2 })).body as { rows: Array<{ id: number; name: string }> };
  const [lead, second] = found.rows as [{ id: number; name: string }, { id: number; name: string }];
  for (const l of [lead, second]) await rpcAs(OWNER, 'contact_upsert', { p_entry_id: l.id, p_contact: { kind: 'email', value: `kontakt${l.id}@lead.example`, isPrimary: true } });

  await signIn(page);
  await page.goto('/leady');
  await page.getByLabel('Szukaj: nazwa, NIP, e-mail, telefon').fill('Przychodnia Testowa 03');
  await expect(page.getByRole('row', { name: new RegExp(lead.name) })).toBeVisible();
  for (const l of [lead, second]) await page.getByRole('row', { name: new RegExp(l.name) }).getByRole('checkbox').check();
  await page.getByLabel('Akcja zbiorcza').selectOption({ label: 'Rozpocznij plan kontaktu…' });
  const dlg = page.getByRole('dialog', { name: 'Rozpocznij plan kontaktu' });
  await shot(page, 'plan-start');
  await dlg.getByRole('button', { name: 'Rozpocznij' }).click();
  await expect(page.getByText(/Plan rozpoczęty: 2 leady/)).toBeVisible();

  // a day off has no work: bring the first step to today
  await rpcAs(OWNER, 'plan_act', { p_entry_id: lead.id, p_action: 'postpone', p_date: new Date().toLocaleDateString('sv') });
  await page.goto('/');
  const row = page.getByRole('row', { name: new RegExp(lead.name) });
  await expect(row).toContainText('Krok 1 z 4: Pierwsza wiadomość (e-mail)');
  await shot(page, 'dzis');
  await row.getByRole('link', { name: 'Napisz e-mail' }).click();

  // the card opens the message with the template of the step; the saved result moves the plan on
  const panel = page.getByRole('region', { name: 'Plan kontaktu' });
  await panel.getByRole('button', { name: 'Napisz e-mail' }).click();
  await expect(page.getByRole('dialog').getByLabel('Temat')).toHaveValue(`Pytanie do ${lead.name}`);
  await page.getByRole('dialog').getByRole('button', { name: 'Otwórz w programie pocztowym' }).click();
  expect((await recordedLinks(page)).at(-1)).toMatch(/^mailto:kontakt/);
  await page.getByRole('dialog', { name: 'Zapisz wynik kontaktu' }).getByRole('button', { name: 'Zapisz', exact: true }).click();
  await expect(panel).toContainText('Krok 2 z 4: Przypomnienie');

  // needs and offer
  await page.getByRole('tab', { name: 'Sprzedaż' }).click();
  await page.getByLabel(/Jak dziś sprawdzają/).fill('Dzwonią do pacjentów');
  await page.getByLabel(/Abonament/).fill('1200');
  await page.getByLabel(/Data wysłania oferty/).fill('2026-12-01');
  await shot(page, 'karta-sprzedaz');
  await page.getByRole('tabpanel').getByRole('button', { name: 'Zapisz' }).click();
  await expect(page.getByText('Zapisano', { exact: true })).toBeVisible();
  expect((await rpcAs(OWNER, 'sales_get', { p_entry_id: lead.id })).body).toMatchObject({ sales: { needs: { check: 'Dzwonią do pacjentów' }, offerMonthly: 1200, offerAt: '2026-12-01' } });

  // a real conversation ends the plan
  await rpcAs(OWNER, 'activity_add', { p_entry_id: lead.id, p_activity: { type: 'call', outcome: 'rozmowa' } });
  await page.getByRole('link', { name: 'Lejek' }).click();
  await expect(page.getByRole('heading', { name: /^Etapy/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /doszło do rozmowy/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /^Plan e2e/ })).toBeVisible();
  await expect(page.getByText('1 200 zł').first()).toBeVisible();
  await shot(page, 'lejek');
  await page.goto('/ustawienia');
  await expect(page.getByRole('heading', { name: 'Plan kontaktu' })).toBeVisible();
  if (process.env.SHOT) await page.getByRole('region', { name: 'Plan kontaktu' }).screenshot({ path: `${process.env.SHOT}/plan-ustawienia.png` });
});
