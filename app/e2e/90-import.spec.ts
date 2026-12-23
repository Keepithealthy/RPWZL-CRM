import { expect, test, type Page } from '@playwright/test';
import { OWNER, indexFile, rpcAs, signIn, standardDataset } from './helpers';
import { plainPraktyka, registerZip } from '../src/features/import/register/fixtures';

// Runs last (file name order): it imports a synthetic file that does not contain the seed entries, so the seed entries
// are reported as "zniknęły z rejestru" and the other specs must not depend on them any more.

type Payload = { name: string; mimeType: string; buffer: Buffer };
async function pick(page: Page, files: Payload | Payload[]) {
  await page.getByLabel('Pliki z rejestru').setInputFiles(files);
}

async function confirmPreview(page: Page) {
  await expect(page.getByRole('heading', { name: 'Co się zmieni' })).toBeVisible({ timeout: 60_000 });
  for (const box of await page.locator('fieldset.imp-warn input[type=checkbox]').all()) await box.check();
  await page.getByRole('button', { name: 'Zatwierdź import' }).click();
}

test.describe.serial('Import', () => {
  test('a version 1 index is refused with an explanation, nothing is written', async ({ page }) => {
    await signIn(page);
    await page.goto('/import');
    const { p, r } = standardDataset();
    await pick(page, await indexFile('rpwdl-index-v1.json.gz', { version: 1, p, r, today: '2026-11-15' }));
    await expect(page.getByRole('alert')).toContainText(/wersj/i);
    await expect(page.getByRole('heading', { name: 'Co się zmieni' })).toHaveCount(0);
    const runs = (await rpcAs(OWNER, 'import_runs')).body as unknown[];
    expect(runs).toHaveLength(1); // only the seed run
  });

  test('a version 2 index imports, shows the diff, and a second import of the same file changes nothing', async ({ page }) => {
    await signIn(page);
    // CRM work that must survive the import (the seed entries are all about to disappear from the register)
    const seeds = (await rpcAs(OWNER, 'leads_search', { p_filter: { q: 'Przychodnia Testowa 05' }, p_sort: null, p_offset: 0, p_limit: 2 })).body as { rows: Array<{ id: number; version: number }> };
    for (const row of seeds.rows) {
      const res = await rpcAs(OWNER, 'lead_update', { p_entry_id: row.id, p_version: row.version, p_patch: { statusId: 6 } });
      expect(res.status).toBe(200);
    }
    const worked = seeds.rows.map((x) => x.id).sort();

    await page.goto('/import');
    const { p, r } = standardDataset();
    const file = await indexFile('rpwdl-index-v2.json.gz', { version: 2, p, r, today: '2026-11-15' });
    await pick(page, file);
    await expect(page.getByRole('heading', { name: 'Co się zmieni' })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Wczytane wpisy')).toBeVisible();
    await confirmPreview(page);
    await expect(page.getByRole('heading', { name: 'Import zakończony' })).toBeVisible({ timeout: 90_000 });
    await expect(page.getByText(/Statusy, notatki, zadania i decyzje walidacji zostały bez zmian/)).toBeVisible();

    // the new entries are searchable; the data-age line moved to the new report date
    await expect(page.getByText('Dane z rejestru: stan na 15.11.2026')).toBeVisible({ timeout: 15_000 });
    const found = (await rpcAs(OWNER, 'leads_count', { p_filter: { inRegister: 'yes' } })).body as { total: number };
    // the file declares Rpm/Rpz/Rpzg/Rpzp; the 45 seed entries of source Rpf (not in the file) are left alone
    expect(found.total).toBe(p.length + r.length + 45);
    const runs = (await rpcAs(OWNER, 'import_runs')).body as Array<{ status: string; counts: { new: number; gone: number } | null }>;
    const last = runs.find((x) => x.counts?.new === p.length + r.length)!;
    expect(last.status).toBe('applied');
    expect(last.counts!.gone).toBe(255); // 300 seed entries - 45 of the undeclared source

    // the diff screen lists the changes of this run
    await page.getByRole('button', { name: 'Zobacz zmiany' }).click();
    await expect(page.getByRole('heading', { name: 'Zmiany z importu' })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Nowe/ })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Zniknęły/ })).toBeVisible();
    await page.getByRole('button', { name: 'Zamknij', exact: true }).click();

    // CRM-entered data is untouched, also on entries that left the register
    const after = (await rpcAs(OWNER, 'leads_search', { p_filter: { status: [6], inRegister: 'all' }, p_sort: null, p_offset: 0, p_limit: 50 })).body as { rows: Array<{ id: number; inRegister: boolean }> };
    expect(after.rows.map((x) => x.id).sort()).toEqual(worked);
    expect(after.rows.every((x) => !x.inRegister)).toBe(true);

    // second import of the very same file: nothing to send
    await page.getByRole('button', { name: 'Wczytaj kolejne pliki' }).click();
    await pick(page, file);
    await expect(page.getByText('Baza jest już zgodna z tymi danymi')).toBeVisible({ timeout: 60_000 });
  });

  test('a prepared import waits while the owner visits Walidacja, and goes on being written on other screens', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Import', exact: true }).click();
    const { p, r } = standardDataset();
    await pick(page, await indexFile('rpwdl-index-wait.json.gz', { version: 2, p: p.slice(0, -1), r, today: '2026-11-15' }));
    await expect(page.getByRole('heading', { name: 'Co się zmieni' })).toBeVisible({ timeout: 60_000 });
    await page.getByRole('link', { name: 'Walidacja' }).click(); // only the menu links there now
    await expect(page.getByText(/Import czeka na Twoje zatwierdzenie/)).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Co się zmieni' })).toBeVisible();

    await page.route('**/rpc/import_begin', async (route) => { await new Promise((f) => setTimeout(f, 1500)); await route.continue(); });
    await confirmPreview(page);
    await page.getByRole('link', { name: 'Leady' }).click();
    await expect(page.getByText(/Import się zapisuje/)).toBeVisible();
    await expect(page.getByText('Import zakończony')).toBeVisible({ timeout: 60_000 });
    await page.getByRole('link', { name: 'Import', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Import zakończony' })).toBeVisible();
    await expect(page.getByText(/nie został dokończony/)).toHaveCount(0);
  });

  test('ZIPs downloaded from the register import directly and leave the other registers alone', async ({ page }) => {
    await signIn(page);
    await page.goto('/import');
    const before = (await rpcAs(OWNER, 'leads_count', { p_filter: { inRegister: 'yes' } })).body as { total: number };
    const zip = (src: string, from: number): Payload => ({ name: `${src}.zip`, mimeType: 'application/zip', buffer: Buffer.from(registerZip(src, [0, 1, 2].map((i) => plainPraktyka(from + i)))) });
    const files = [zip('Rpdl', 100), zip('Rpdlg', 200)];
    await pick(page, files);
    await expect(page.getByText('RPWDL 2026-11-14 (pliki: 2)')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/Nie wczytano rejestrów: Podmioty lecznicze, /)).toBeVisible();
    await confirmPreview(page);
    await expect(page.getByRole('heading', { name: 'Import zakończony' })).toBeVisible({ timeout: 90_000 });
    const after = (await rpcAs(OWNER, 'leads_count', { p_filter: { inRegister: 'yes' } })).body as { total: number };
    expect(after.total).toBe(before.total + 6);
    await page.getByRole('button', { name: 'Wczytaj kolejne pliki' }).click();
    await pick(page, files);
    await expect(page.getByText('Baza jest już zgodna z tymi danymi')).toBeVisible({ timeout: 60_000 });
  });
});
