/** The sales process (SPEC 4.15): texts and the shared query. */
import { useQuery } from '@tanstack/react-query';
import type { LeadPlan, Need, PlanEnd, PlanSkip, PlanStep, SalesPlan } from '../../lib/contract';
import { rpc } from '../../lib/api';
import { countPl, leadsPl } from '../../lib/format';

export const useSales = (entryId: number) => useQuery({ queryKey: ['sales', entryId], queryFn: () => rpc('sales_get', { p_entry_id: entryId }) });

export const KIND_PL: Record<PlanStep['kind'], string> = { email: 'e-mail', sms: 'SMS', call: 'telefon' };
export const DO_PL: Record<PlanStep['kind'], string> = { email: 'Napisz e-mail', sms: 'Napisz SMS', call: 'Zadzwoń' };
export const END_PL: Record<PlanEnd, string> = {
  reply: 'lead odpowiedział', talk: 'doszło do rozmowy', refused: 'lead odmówił', dnc: 'nie kontaktować', status: 'zmieniono status', manual: 'zatrzymany ręcznie', finished: 'brak odpowiedzi, plan wyczerpany',
};
export const PROBLEM_PL: Record<NonNullable<LeadPlan['problem']>, string> = {
  bounce: 'E-mail wrócił: adres nie działa. Popraw adres na zakładce „Kontakt” i wyślij jeszcze raz albo pomiń krok.',
  bad_number: 'Zły numer telefonu. Popraw numer na zakładce „Kontakt” i zadzwoń albo pomiń krok.',
};
const SKIP_PL: Record<PlanSkip, string> = {
  dnc: '„nie kontaktować”', gone: 'zniknął z rejestru', closed: 'klient lub odrzucony', active: 'plan już trwa', noContact: 'brak adresu lub numeru',
};
export const skippedText = (s: Partial<Record<PlanSkip, number>>): string => Object.entries(s).map(([k, n]) => `${SKIP_PL[k as PlanSkip]}: ${n}`).join(', ');

/** Questions to ask a lead, in this order. */
export const NEED_PL: Record<Need, [label: string, hint: string]> = {
  person: ['Kto odpowiada za profilaktykę i organizację opieki', 'imię, funkcja, jak się skontaktować'],
  check: ['Jak dziś sprawdzają, czy pacjent wykonał badanie', 'np. dzwonią, zeszyt, nikt nie sprawdza'],
  loss: ['Na którym etapie tracą pacjentów', 'np. po skierowaniu, przed odbiorem wyniku'],
  reminders: ['Przypomnienia i kto je wysyła', 'np. SMS z systemu, rejestracja telefonicznie'],
  programs: ['Programy profilaktyczne i opieka koordynowana', 'co prowadzą i jak im idzie'],
  system: ['System gabinetowy i liczba pacjentów', 'nazwa programu, ilu mają zapisanych'],
};

export const stepText = (p: LeadPlan): string => (p.kind === 'close' ? 'Plan wyczerpany, brak odpowiedzi' : `Krok ${p.step} z ${p.steps}: ${p.name ?? ''} (${KIND_PL[p.kind]}${p.tries > 0 ? `, próba ${p.tries + 1}` : ''})`);
export const closeText = (plan: SalesPlan | undefined): string => `Zamknij: „${plan?.finish.status ?? 'Nie teraz'}”, wróć za ${countPl(plan?.finish.returnDays ?? 90, 'dzień', 'dni', 'dni')}`;
export const startedText = (r: { started: number; from: string | null; to: string | null; skipped: Partial<Record<PlanSkip, number>> }, date: (iso: string) => string): string =>
  [r.started > 0 ? `Plan rozpoczęty: ${leadsPl(r.started)}, pierwszy krok ${r.from === r.to ? date(r.from!) : `od ${date(r.from!)} do ${date(r.to!)}`}` : 'Nie rozpoczęto żadnego planu',
    ...(Object.keys(r.skipped).length > 0 ? [`pominięte: ${skippedText(r.skipped)}`] : [])].join('; ');
export const PLN = (n: number | null | undefined): string => (n === null || n === undefined ? '–' : `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} zł`);
