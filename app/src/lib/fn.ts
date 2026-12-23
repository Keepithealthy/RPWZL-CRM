/** Calls of our own Vercel functions (app/api/*.ts) with the signed-in user's token. */
import { CrmError, toCrmError } from './api';
import { supabase } from './supabase';

/** `errors` maps the function's error keys to Polish texts; errors of the database get their usual text. */
export async function callFunction<T>(name: 'claude' | 'mail', body: Record<string, unknown>, errors: Record<string, string>, fallback: string): Promise<T> {
  const { data } = await supabase.auth.getSession();
  let res: Response;
  try {
    res = await fetch(`/api/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token ?? ''}` },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw toCrmError(e);
  }
  const out = (await res.json().catch(() => null)) as (T & { error?: string; code?: string; message?: string }) | null;
  if (res.ok && out) return out;
  if (out?.error === 'database' && out.code) throw toCrmError({ code: out.code, message: out.message });
  const key = out?.error ?? '';
  throw new CrmError('UNKNOWN', Object.hasOwn(errors, key) ? errors[key]! : fallback, key);
}
