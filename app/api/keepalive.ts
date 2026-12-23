// Vercel Schedules calls this private function every four hours (vercel.json). Supabase pauses a Free project after a
// week with too few database queries, so each run makes the database answer one.
// The query is api.me() without a signed-in user: Postgres itself refuses it (42501), which proves that the database is
// awake and needs no secret and no grant to `anon`.

export async function pingDatabase(url = process.env.VITE_SUPABASE_URL, key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY): Promise<void> {
  if (!url || !key) throw new Error('keepalive: VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY is not set');
  const res = await fetch(`${url}/rest/v1/rpc/me`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json', 'Content-Profile': 'api' },
    body: '{}',
    signal: AbortSignal.timeout(8000),
  });
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  if (body?.code !== '42501') throw new Error(`keepalive: the database did not answer (HTTP ${res.status})`);
}

export async function POST(): Promise<Response> {
  await pingDatabase(); // a throw is recorded as a failed run in Vercel (Observability, Schedules)
  return new Response(null, { status: 200 });
}
