/** Clawbot: the shared query and the calls of the Vercel function /api/mail. */
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { rpc } from '../../lib/api';
import { callFunction } from '../../lib/fn';
import type { BotPanel } from '../../lib/contract';

export const useBotPanel = () => useQuery({ queryKey: ['bot', 'panel'], queryFn: () => rpc('bot_panel', {}), staleTime: 30_000, refetchInterval: 120_000 });
export function invalidateBot(qc: QueryClient) {
  for (const k of ['bot', 'lead', 'leads', 'today', 'sales', 'work', 'funnel', 'timeline']) void qc.invalidateQueries({ queryKey: [k] });
}

export const MAIL_ERROR_PL: Record<string, string> = {
  google_not_configured: 'Brakuje danych aplikacji Google. Dodaj w Vercel zmienne RPWZL_CRM_GOOGLE_CLIENT_ID i RPWZL_CRM_GOOGLE_CLIENT_SECRET i wdróż CRM ponownie (instrukcja: docs/OPERATIONS.md, część „Clawbot”).',
  google_client: 'Google odrzucił dane aplikacji. Sprawdź w Vercel zmienne RPWZL_CRM_GOOGLE_CLIENT_ID i RPWZL_CRM_GOOGLE_CLIENT_SECRET.',
  google_revoked: 'Google wycofał zgodę na dostęp do skrzynki. Połącz ją ponownie w Ustawieniach.',
  google_scopes: 'Google nie dał obu potrzebnych zgód. Połącz skrzynkę ponownie i zaznacz na ekranie Google wysyłanie oraz czytanie wiadomości.',
  google_unavailable: 'Google chwilowo nie odpowiada. Spróbuj ponownie za kilka minut.',
  gmail_401: 'Google wycofał zgodę na dostęp do skrzynki. Połącz ją ponownie w Ustawieniach.',
  gmail_403: 'Gmail odmówił: brak uprawnień albo wyłączone Gmail API w projekcie Google.',
  gmail_429: 'Gmail ograniczył liczbę wiadomości. Spróbuj później.',
  gmail_400: 'Gmail odrzucił wiadomość. Sprawdź adres odbiorcy.',
  no_mailbox: 'Skrzynka pocztowa nie jest połączona.',
  newer_message: 'W rozmowie pojawiła się nowsza wiadomość, więc nic nie wysłano. Przeczytaj ją na ekranie „Clawbot” (przycisk „Sprawdź skrzynkę”).',
  not_a_reply: 'To nie była odpowiedź na naszą wiadomość od tego odbiorcy, więc bot jej nie wysłał.',
  send_unknown: 'Gmail nie potwierdził wysyłki. Sprawdź w folderze „Wysłane”, czy wiadomość poszła, zanim wyślesz ją ponownie.',
  bounce: 'Adres odbiorcy nie działa: wiadomość wróciła.',
};
const FALLBACK = 'Nie udało się połączyć ze skrzynką. Spróbuj ponownie; jeśli się powtarza, daj znać osobie, która opiekuje się CRM.';
export const mailErrorText = (key: string): string => (Object.hasOwn(MAIL_ERROR_PL, key) ? MAIL_ERROR_PL[key]! : key);

export const callMail = <T,>(body: Record<string, unknown>): Promise<T> => callFunction<T>('mail', body, MAIL_ERROR_PL, FALLBACK);

/** While somebody looks at a screen that shows answers, the mailbox is checked every two minutes. */
export function useMailSync(panel: BotPanel | undefined) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['mail-sync'], enabled: Boolean(panel?.mailbox), refetchInterval: 120_000, retry: false, staleTime: 0, gcTime: 0,
    queryFn: async () => {
      const r = await callMail<{ added: number }>({ action: 'sync' }).finally(() => void qc.invalidateQueries({ queryKey: ['bot'] }));
      if (r.added > 0) invalidateBot(qc);
      return r;
    },
  });
}
