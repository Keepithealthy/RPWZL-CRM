import '../../test/autocleanup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { LeadPlan, SalesCard } from '../../lib/contract';
import { leadCard, me, refData } from '../../test/factories';
import { makeRpc, renderApp } from '../../test/render';

const rpcMock = vi.fn();
vi.mock('../../lib/api', async (orig) => ({ ...(await orig<typeof import('../../lib/api')>()), rpc: (...a: unknown[]) => rpcMock(...a) }));
vi.mock('../auth/AuthProvider', () => ({ useMe: () => me, useIsOwner: () => true }));

import { PlanPanel } from './PlanPanel';
import { PlanSettingsPanel } from './PlanSettingsPanel';
import { PlanStartDialog } from './PlanStartDialog';
import { SalesTab } from './SalesTab';
import { PLN, skippedText, startedText } from './sales';

const plan = (o: Partial<LeadPlan> = {}): LeadPlan => ({ state: 'active', step: 1, steps: 2, kind: 'email', name: 'Pierwsza wiadomość', template: 'Pierwszy', dueAt: '2020-01-02', tries: 0, problem: null, reason: null, startedAt: '2020-01-02T08:00:00Z', endedAt: null, ...o });
const card = (o: Partial<SalesCard> = {}): SalesCard => ({
  sales: { segment: null, segmentAuto: 'poz', brief: null, needs: { person: 'Kierownik' }, offerMonthly: null, offerSetup: null, offerAt: null, offerNote: null, lostReason: null }, plan: null, draft: false, lastSent: null, ...o,
});
function setup(table: Record<string, unknown>) {
  const t = makeRpc({ ref_data: refData(), ...table });
  rpcMock.mockImplementation(t.fn);
  return { ...t, args: (name: string) => t.calls.filter((c) => c.name === name).map((c) => c.args) };
}
beforeEach(() => { rpcMock.mockReset(); });

describe('texts', () => {
  it('formats amounts and the result of a start', () => {
    expect([PLN(null), PLN(0), PLN(1234567)]).toEqual(['–', '0 zł', '1 234 567 zł']);
    expect(skippedText({ dnc: 1, noContact: 2 })).toBe('„nie kontaktować”: 1, brak adresu lub numeru: 2');
    const d = (s: string) => s;
    expect(startedText({ started: 1, from: 'A', to: 'A', skipped: {} }, d)).toBe('Plan rozpoczęty: 1 lead, pierwszy krok A');
    expect(startedText({ started: 0, from: null, to: null, skipped: { active: 1 } }, d)).toBe('Nie rozpoczęto żadnego planu; pominięte: plan już trwa: 1');
  });
});

describe('PlanPanel', () => {
  it('opens the message of the current step and can skip it', async () => {
    const t = setup({ sales_get: card({ plan: plan() }), plan_act: plan({ step: 2 }) });
    const onDo = vi.fn();
    renderApp(<PlanPanel card={leadCard()} onDo={onDo} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Napisz e-mail' }));
    expect(onDo).toHaveBeenCalledWith('email', 'Pierwszy');
    fireEvent.click(screen.getByRole('button', { name: 'Pomiń krok' }));
    await waitFor(() => expect(t.args('plan_act')).toEqual([{ p_entry_id: 1, p_action: 'skip', p_date: null }]));
  });
  it('offers only closing when the steps are used up, and says why a plan ended', async () => {
    setup({ sales_get: card({ plan: plan({ step: 3, kind: 'close', name: null, template: null }) }) });
    const { unmount } = renderApp(<PlanPanel card={leadCard()} onDo={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Zamknij: „Nie teraz”, wróć za 90 dni' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pomiń krok' })).toBeNull();
    unmount();
    setup({ sales_get: card({ plan: plan({ state: 'stopped', reason: 'reply', endedAt: '2026-01-05T08:00:00Z' }) }) });
    renderApp(<PlanPanel card={leadCard()} onDo={() => {}} />);
    expect(await screen.findByText(/lead odpowiedział/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Wznów' })).toBeTruthy();
  });
});

describe('PlanStartDialog', () => {
  it('sends the date and the daily number for a selection', async () => {
    const t = setup({ plan_start: { started: 2, skipped: {}, from: '2030-01-07', to: '2030-01-08' } });
    const onDone = vi.fn();
    renderApp(<PlanStartDialog target={{ entryIds: [1, 2] }} count={2} onClose={() => {}} onDone={onDone} />);
    fireEvent.change(await screen.findByLabelText(/Pierwszy krok od dnia/), { target: { value: '2030-01-07' } });
    fireEvent.change(screen.getByLabelText(/Ilu leadów/), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rozpocznij' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(t.args('plan_start')).toEqual([{ p_target: { entryIds: [1, 2] }, p_options: { startAt: '2030-01-07', perDay: 1 } }]);
  });
});

describe('SalesTab', () => {
  it('saves only what changed; an emptied need is cleared; a wrong amount is not sent', async () => {
    const t = setup({ sales_get: card(), sales_set: card().sales });
    renderApp(<SalesTab card={leadCard()} />);
    const save = (await screen.findByRole('button', { name: 'Zapisz' })) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Abonament/), { target: { value: '12,5' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Abonament/), { target: { value: '1 200' } });
    fireEvent.change(screen.getByLabelText(/Kto odpowiada/), { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(t.args('sales_set')).toEqual([{ p_entry_id: 1, p_patch: { offerMonthly: 1200, needs: { person: null } } }]));
  });
});

describe('PlanSettingsPanel', () => {
  const template = (name: string) => ({ id: 1, kind: 'email', name, subject: 'T', body: 'B', active: true, sort: 1, updatedAt: '' });
  it('does not save a plan that names a missing template', async () => {
    setup({ templates_list: [template('Inny')] });
    renderApp(<PlanSettingsPanel />);
    expect(await screen.findByText(/Nie ma już szablonów: Pierwszy/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Zapisz plan' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('saves changed steps', async () => {
    const t = setup({ templates_list: [template('Pierwszy')], plan_set: {} });
    renderApp(<PlanSettingsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Usuń krok 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz plan' }));
    await waitFor(() => expect(t.args('plan_set')).toHaveLength(1));
    expect((t.args('plan_set')[0]!.p_plan as { steps: unknown[] }).steps).toHaveLength(1);
  });
});
