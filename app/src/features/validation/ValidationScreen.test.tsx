import '../../test/autocleanup';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiAnswer, AiStatus, LeadRow, ProposalDetail, ProposalSummary } from '../../lib/contract';
import { makeRpc, renderApp } from '../../test/render';

const holder: { fn: (name: string, args: Record<string, unknown>) => Promise<unknown> } = { fn: () => Promise.reject(new Error('no rpc')) };
vi.mock('../../lib/api', async (orig) => {
  const real = await orig<typeof import('../../lib/api')>();
  return { ...real, rpc: (name: string, args: Record<string, unknown>) => holder.fn(name, args) };
});

const auth = vi.hoisted(() => ({ owner: true }));
vi.mock('../auth/AuthProvider', () => ({ useIsOwner: () => auth.owner }));
vi.mock('../../lib/supabase', () => ({ supabase: { auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'tok' } } }) } } }));

import ValidationScreen from './ValidationScreen';

const row = (id: number, o: Partial<LeadRow>): LeadRow => ({
  id, kind: 'p', src: 'Rpm', name: `Wpis ${id}`, nip: '1234567890', email: null, tel: null, miasto: 'Testowo', woj: 'testowe', inRegister: true, entityType: 1,
  qflags: 0, accountKey: 'n:1234567890', accountSize: 1, ...o,
}) as LeadRow;

const prop = (id: number, kind: ProposalSummary['kind'], members: string[], extra: Partial<ProposalSummary> = {}): ProposalSummary => ({
  id, kind, matchValue: kind === 'email' ? 'wspolny@firma.pl' : 'n:1234567890', confidence: 85, groupKey: 'g' + id, status: 0, members, newMembers: [], decidedBy: null, decidedAt: null, note: null, networkId: null, ...extra,
});

const aiStatus = (o: Partial<AiStatus> = {}): AiStatus => ({
  model: 'claude-opus-5-6', effort: 'medium', trialItems: 200,
  threshold: null, openRuns: [], toAssess: 0, waiting: { accept: 0, reject: 0, unsure: 0 }, applied: 0, undone: 0,
  levels: [95, 90, 80].map((from) => ({ from, waiting: 0, checked: 0, agreed: 0 })), finished: [], lastError: null, ...o,
});
const answer = (o: Partial<AiAnswer> = {}): AiAnswer => ({ id: 50, verdict: 'accept', confidence: 92, reason: 'Ta sama marka.', networkName: null, fixedEmail: null, error: null, state: 'proposed', ...o });

function setup(opts: { accounts?: ProposalSummary[]; networks?: ProposalSummary[]; details?: Record<number, LeadRow[]>; ai?: AiStatus; records?: Record<string, AiAnswer> } = {}) {
  const accounts = opts.accounts ?? [];
  const networks = opts.networks ?? [];
  const { fn, calls } = makeRpc({
    ref_data: { me: { memberId: 1, role: 'owner' }, members: [], statuses: [], tags: [], views: [{ id: 3, name: 'POZ', scope: 'system', filter: { kind: 'p' } }], lists: [], lastImport: null, settings: {} },
    val_summary: { queues: { accounts: { open: accounts.length, decided: 0 }, networks: { open: networks.length, decided: 0 }, records: { open: 0, decided: 0 } }, byKind: {}, records: { doSprawdzenia: 7, zweryfikowany: 0, odrzucony: 0, niezweryfikowany: 0 } },
    val_queue: (a: Record<string, unknown>) => (a.p_queue === 'accounts' ? accounts : networks),
    val_proposal_get: (a: Record<string, unknown>) => {
      const id = a.p_id as number;
      const all = [...accounts, ...networks];
      const p = all.find((x) => x.id === id)!;
      return { ...p, entries: opts.details?.[id] ?? [] } satisfies ProposalDetail;
    },
    networks_list: [{ id: 9, name: 'Sieć Zdrowie', note: null, accounts: 3, entries: 4, createdAt: '2026-01-01' }],
    val_decide: (a: Record<string, unknown>) => ({ ...(([...accounts, ...networks].find((x) => x.id === a.p_id)) as ProposalSummary), networkId: 5 }),
    val_account_link: [],
    ai_status: () => opts.ai ?? aiStatus(),
    ai_for_entries: opts.records ?? {},
    ai_undo: { ok: true },
    ai_threshold_set: { ok: true },
    ai_apply: { applied: 12, refused: 1, remaining: 0 },
    contact_upsert: {},
    lead_update: {},
    leads_count: { total: 7 },
    leads_search: { rows: [row(70, { qflags: 8, name: 'Zły NIP sp. z o.o.' })] },
  });
  holder.fn = (n, a) => fn(n, a) as Promise<unknown>;
  return calls;
}

beforeEach(() => { auth.owner = true; holder.fn = () => Promise.reject(new Error('no rpc')); });

describe('ValidationScreen', () => {
  it('shows the purpose line, counters on the tabs and the segment selector', async () => {
    setup({ accounts: [prop(1, 'account_check', ['n:1234567890'])], networks: [prop(2, 'email', ['n:1', 'n:2']), prop(3, 'domain', ['n:1', 'n:2'])] });
    renderApp(<ValidationScreen />);
    expect(screen.getByText(/Tu potwierdzasz, kto jest kim/)).toBeTruthy();
    await screen.findByRole('tab', { name: 'Konta (1)' });
    expect(screen.getByRole('tab', { name: 'Sieci i duplikaty (2)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Rekordy do sprawdzenia (7)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'POZ' })).toBeTruthy();
  });

  it('groups network proposals with identical members into one card with combined confidence', async () => {
    setup({ networks: [prop(2, 'email', ['n:1', 'n:2'], { groupKey: 'same' }), prop(3, 'domain', ['n:1', 'n:2'], { groupKey: 'same', confidence: 70 })] });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Sieci i duplikaty/ }));
    const cards = await screen.findAllByRole('article');
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).getByText(/pewność 90/)).toBeTruthy();
    expect(within(cards[0]!).getByText(/Ten sam adres e-mail/)).toBeTruthy();
    expect(within(cards[0]!).getByText(/Ta sama domena e-mail/)).toBeTruthy();
  });

  it('rejecting an account_check warns which entries the server will split out and sends only the decision', async () => {
    const entries = [row(1, { entityType: 1, name: 'Spółka Test' }), row(2, { entityType: 4, kind: 'r', name: 'Gabinet Test' }), row(3, { entityType: 5, kind: 'r', name: 'Grupa Test' })];
    const calls = setup({ accounts: [prop(1, 'account_check', ['n:1234567890'])], details: { 1: entries } });
    renderApp(<ValidationScreen />);
    await screen.findByRole('link', { name: 'Spółka Test' }); // the first card is active and shows its entries
    expect(screen.getByText(/rozdzieli konto/).textContent).toContain('Spółka Test');
    fireEvent.click(screen.getByRole('button', { name: /To różne podmioty/ }));
    await waitFor(() => expect(calls.some((c) => c.name === 'val_decide')).toBe(true));
    // the database does the split inside val_decide (CONTRACT Deviations 10): no separate val_account_link call
    expect(calls.filter((c) => c.name === 'val_account_link')).toHaveLength(0);
    expect(calls.find((c) => c.name === 'val_decide')!.args).toMatchObject({ p_id: 1, p_decision: { decision: 'reject' } });
  });

  it('confirming a network opens the dialog with the largest member as default name and sends the chosen members', async () => {
    const entries = [row(1, { accountKey: 'n:1', name: 'Przychodnia Alfa' }), row(2, { accountKey: 'n:2', name: 'Przychodnia Beta' }), row(3, { accountKey: 'n:2', kind: 'r', name: 'Gabinet Beta' }), row(4, { accountKey: 'n:3', name: 'Inna' })];
    const calls = setup({
      networks: [prop(2, 'email', ['n:1', 'n:2', 'n:3'], { groupKey: 'same' }), prop(3, 'www', ['n:1', 'n:2', 'n:3'], { groupKey: 'same', confidence: 80 })],
      details: { 2: entries, 3: entries },
    });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Sieci i duplikaty/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Potwierdź sieć/ }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Nazwa sieci') as HTMLInputElement).value).toBe('Przychodnia Beta');
    fireEvent.click(within(dialog).getByLabelText(/Inna/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Zapisz sieć' }));
    await waitFor(() => expect(calls.filter((c) => c.name === 'val_decide')).toHaveLength(2));
    const d = calls.filter((c) => c.name === 'val_decide');
    expect(d[0]!.args).toMatchObject({ p_id: 2, p_decision: { decision: 'accept', newNetworkName: 'Przychodnia Beta', memberKeys: ['n:1', 'n:2'] } });
    // the second proposal joins the network the first one created
    expect(d[1]!.args).toMatchObject({ p_id: 3, p_decision: { decision: 'accept', networkId: 5, memberKeys: ['n:1', 'n:2'] } });
  });

  it('keyboard: J moves to the next card, N rejects the active one, L postpones it', async () => {
    const calls = setup({ networks: [prop(2, 'email', ['n:1', 'n:2']), prop(3, 'email', ['n:3', 'n:4'], { matchValue: 'drugi@firma.pl', confidence: 70 })] });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Sieci i duplikaty/ }));
    await screen.findAllByRole('article');
    fireEvent.keyDown(window, { key: 'j' });
    await waitFor(() => expect(screen.getAllByRole('article')[1]!.className).toContain('active'));
    fireEvent.keyDown(window, { key: 'n' });
    await waitFor(() => expect(calls.find((c) => c.name === 'val_decide')?.args).toMatchObject({ p_id: 3, p_decision: { decision: 'reject' } }));
    fireEvent.keyDown(window, { key: 'l' });
    await waitFor(() => expect(screen.getAllByRole('article').some((a) => a.className.includes('skipped'))).toBe(true));
    // the postponed card sinks to the end and the other one becomes active
    expect(screen.getAllByRole('article')[0]!.className).toContain('active');
  });

  it('ignores shortcuts while typing in a field', async () => {
    const calls = setup({ networks: [prop(2, 'email', ['n:1', 'n:2'])] });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Sieci i duplikaty/ }));
    await screen.findAllByRole('article');
    const select = screen.getByLabelText('Pokaż tylko propozycje dla widoku');
    fireEvent.keyDown(select, { key: 'n' });
    expect(calls.some((c) => c.name === 'val_decide')).toBe(false);
  });

  it('decided proposals can be reopened', async () => {
    const calls = setup({ accounts: [prop(1, 'account_check', ['n:1234567890'], { status: 2, decidedAt: '2026-11-01T10:00:00Z' })] });
    renderApp(<ValidationScreen />);
    fireEvent.change(await screen.findByLabelText('Pokaż'), { target: { value: '2' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Cofnij decyzję' }));
    await waitFor(() => expect(calls.find((c) => c.name === 'val_decide')?.args).toMatchObject({ p_decision: { decision: 'reopen' } }));
  });

  it('records queue lists leads to check with their problems and links to the contact tab', async () => {
    setup({});
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Rekordy do sprawdzenia/ }));
    const link = await screen.findByRole('link', { name: 'Zły NIP sp. z o.o.' });
    expect(link.getAttribute('href')).toBe('/lead/70?tab=kontakt');
    expect(screen.getByText('NIP z błędną sumą kontrolną')).toBeTruthy();
  });
});

describe('Claude', () => {
  const reply = (body: unknown, status = 200) => vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(Response.json(body, { status })));
  afterEach(() => vi.unstubAllGlobals());

  it('starts a trial after a confirmation that says what is sent', async () => {
    setup({ ai: aiStatus({ toAssess: 2650 }) });
    const f = reply({ started: 200 });
    vi.stubGlobal('fetch', f);
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Zrób próbę na 200 pozycjach' }));
    expect(await screen.findByText(/Claude dostanie nazwy, adresy, NIP-y i dane kontaktowe.*niczego nie zatwierdzi/)).toBeTruthy();
    expect(f).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Wyślij' }));
    await screen.findByText(/Wysłano do Claude: 200/);
    const [url, init] = f.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('/api/claude');
    expect(JSON.parse(String(init.body))).toEqual({ action: 'start', trial: true });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('explains a missing key in Polish', async () => {
    setup({ ai: aiStatus({ toAssess: 5 }) });
    vi.stubGlobal('fetch', reply({ error: 'no_key' }, 503));
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Zrób próbę na 5 pozycjach' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Wyślij' }));
    expect(await screen.findByText(/Brakuje klucza Claude/)).toBeTruthy();
  });

  it('shows agreement and approves only after the owner picks a level and confirms', async () => {
    const calls = setup({ ai: aiStatus({
      toAssess: 2450, waiting: { accept: 90, reject: 40, unsure: 30 }, finished: [{ model: 'claude-opus-5-6', effort: 'medium', items: 200, inputTokens: 100_000, outputTokens: 60_000 }],
      levels: [{ from: 95, waiting: 60, checked: 20, agreed: 20 }, { from: 90, waiting: 100, checked: 40, agreed: 38 }],
    }) });
    renderApp(<ValidationScreen />);
    expect(await screen.findByText('38 (95%)')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Oceń pozostałe 2.450 \(około 9,80 USD\)/ })).toBeTruthy(); // 0.80 USD for 200
    fireEvent.change(screen.getByLabelText('Zatwierdzaj automatycznie'), { target: { value: '90' } });
    expect(await screen.findByText(/od razu zatwierdzi 100 pozycji z pewnością od 90/)).toBeTruthy();
    expect(calls.some((c) => c.name === 'ai_threshold_set')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Zatwierdź' }));
    expect(await screen.findByText('Claude zatwierdził: 12, do decyzji człowieka: 1')).toBeTruthy();
    expect(calls.filter((c) => c.name.startsWith('ai_t') || c.name === 'ai_apply').map((c) => c.args)).toEqual([{ p_value: 90 }, { p_limit: 25 }]);
  });

  it('collects open runs for the owner only', async () => {
    const run = { id: 1, trial: true, items: 200, startedAt: '2026-12-23T10:00:00Z', batchId: 'b' };
    const f = reply({ finished: 0, open: 1 });
    vi.stubGlobal('fetch', f);
    auth.owner = false;
    setup({ ai: aiStatus({ openRuns: [run] }) });
    const member = renderApp(<ValidationScreen />);
    await screen.findByText(/Claude ocenia 200 pozycji/);
    expect(f).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /próbę|Oceń/ })).toBeNull();
    member.unmount();
    auth.owner = true;
    renderApp(<ValidationScreen />);
    await waitFor(() => expect(f).toHaveBeenCalledTimes(1));
  });

  it('shows the answer on a card and suggests its network name', async () => {
    setup({ networks: [prop(2, 'email', ['n:1', 'n:2'], { ai: answer({ networkName: 'Marka Testowa' }) })], details: { 2: [row(1, { accountKey: 'n:1' }), row(2, { accountKey: 'n:2' })] } });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Sieci i duplikaty/ }));
    const note = await screen.findByRole('note', { name: 'Ocena Claude' });
    expect(note.textContent).toMatch(/Claude: Potwierdź sieć pewność 92.*Ta sama marka/);
    fireEvent.click(screen.getByRole('button', { name: /^Potwierdź sieć/ }));
    expect(((await screen.findByLabelText('Nazwa sieci')) as HTMLInputElement).value).toBe('Marka Testowa');
  });

  it('lists and undoes the decisions Claude made', async () => {
    const calls = setup({ accounts: [prop(1, 'account_check', ['n:1'], { status: 2, decidedAt: '2026-12-23T10:00:00Z', note: 'Claude (pewność 96): x', ai: answer({ state: 'applied', verdict: 'reject' }) })] });
    renderApp(<ValidationScreen />);
    fireEvent.change(await screen.findByLabelText('Ocena Claude'), { target: { value: 'applied' } });
    await waitFor(() => expect(calls.some((c) => c.name === 'val_queue' && c.args.p_ai === 'applied' && c.args.p_status === null)).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Cofnij decyzję Claude' }));
    await waitFor(() => expect(calls.find((c) => c.name === 'ai_undo')?.args).toEqual({ p_id: 50 }));
  });

  it('records: agreeing saves the corrected e-mail and the status', async () => {
    const calls = setup({ records: { 70: answer({ fixedEmail: 'kontakt@example.pl' }) } });
    renderApp(<ValidationScreen />);
    fireEvent.click(await screen.findByRole('tab', { name: /Rekordy/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Zgadzam się' }));
    await waitFor(() => expect(calls.find((c) => c.name === 'lead_update')?.args).toMatchObject({ p_entry_id: 70, p_patch: { validation: 2 } }));
    expect(calls.find((c) => c.name === 'contact_upsert')?.args).toMatchObject({ p_contact: { kind: 'email', value: 'kontakt@example.pl', isPrimary: true } });
  });
});
