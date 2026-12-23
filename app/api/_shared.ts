// Shared by the Vercel functions in this directory (files starting with _ are not functions themselves).
import type { RpcArgs, RpcName, RpcResult } from '../src/lib/contract';

/** `key` is an error key the browser has a Polish text for; `code`, `message` and `details` come from the database (CONTRACT 2). */
export class Refused extends Error {
  constructor(readonly status: number, readonly key: string, readonly code?: string, readonly dbKey?: string, readonly details?: string) { super(key); }
}

export type Rpc = <N extends RpcName>(name: N, args: RpcArgs<N>) => Promise<RpcResult<N>>;

export function database(): { url: string; key: string } {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Refused(500, 'not_configured');
  return { url, key };
}

/** The caller's own token: the RPCs decide what it may do. */
export function bearer(request: Request): string {
  const authorization = request.headers.get('authorization') ?? '';
  if (!/^Bearer \S+$/.test(authorization)) throw new Refused(401, 'database', 'CR401');
  return authorization;
}

export function rpcAs(authorization: string): Rpc {
  const { url, key } = database();
  return async (name, args) => {
    const res = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: key, Authorization: authorization, 'Content-Type': 'application/json', 'Content-Profile': 'api' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(58_000),
    });
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      const e = (body ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
      const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
      throw new Refused(res.status === 401 || res.status === 403 ? res.status : 502, 'database', text(e.code), text(e.message), text(e.details));
    }
    return body as RpcResult<typeof name>;
  };
}

/** The error answer of claude.ts and mail.ts. */
export const refusal = (e: Refused): Response => Response.json({ error: e.key, code: e.code, message: e.dbKey }, { status: e.status });
