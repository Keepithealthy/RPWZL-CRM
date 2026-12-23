// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM } from '../../../api/_claude';
import { POST, answersOf, batchRequests } from '../../../api/claude';

type Json = Record<string, unknown>;
const config = { model: 'claude-sonnet-5-6', effort: 'low' as const, trialItems: 50, rules: 'Apteki odrzucaj.' };
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ item: i + 1, question: 'network' }));
const answer = (item: number, o: Json = {}) => ({ item, verdict: 'accept', confidence: 90, reason: 'Ta sama marka.', network_name: null, fixed_email: null, ...o });
const message = (results: unknown, o: Json = {}) => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ results }) }], usage: { input_tokens: 100, output_tokens: 50 }, ...o });

/** One fake network for both services: `rpc` answers PostgREST, `claude` answers api.anthropic.com. */
function network(h: { rpc: (name: string, args: Json) => unknown; claude: (method: string, path: string, body: Json | null) => unknown }) {
  const calls: Array<{ to: 'rpc' | 'claude'; what: string; body: Json; headers: Headers }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    const isRpc = url.hostname === 'db.test';
    const what = isRpc ? url.pathname.split('/').pop()! : `${init?.method ?? 'GET'} ${url.pathname}`.toUpperCase();
    calls.push({ to: isRpc ? 'rpc' : 'claude', what, body, headers });
    const out = what === 'ai_config_get' ? { config, runs: [] } : isRpc ? h.rpc(what, body) : h.claude((init?.method ?? 'GET').toUpperCase(), url.pathname, body);
    return out instanceof Response ? out : Response.json(out);
  }));
  return calls;
}
const call = (body: Json, authorization = 'Bearer user-token') =>
  POST(new Request('https://crm.test/api/claude', { method: 'POST', headers: { authorization }, body: JSON.stringify(body) }));
const apiError = (status: number, type: string, msg = 'x') => Response.json({ type: 'error', error: { type, message: msg } }, { status, headers: { 'x-should-retry': 'false' } });

beforeEach(() => {
  vi.stubEnv('VITE_SUPABASE_URL', 'https://db.test');
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'pk');
  vi.stubEnv('RPWZL_CRM_CLAUDE_API_KEY', 'test-key');
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://claude.test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('batchRequests', () => {
  it('puts ten items into a request and names the range', () => {
    const r = batchRequests(items(23), config);
    expect(r.map((x) => x.custom_id)).toEqual(['items_1_10', 'items_11_20', 'items_21_23']);
    expect(JSON.parse(r[2]!.params.messages[0]!.content as string)).toEqual({ items: items(23).slice(20) });
  });
  it("uses the owner's model, effort and rules", () => {
    const [r] = batchRequests(items(1), config);
    expect(r!.params).toMatchObject({ model: 'claude-sonnet-5-6', max_tokens: 16_000, output_config: { effort: 'low' } });
    expect(r!.params.system).toContain('Apteki odrzucaj.');
    expect(batchRequests(items(1), { ...config, effort: 'high', rules: ' ' })[0]!.params).toMatchObject({ max_tokens: 64_000, system: SYSTEM });
  });
});

describe('answersOf', () => {
  const m = (results: unknown, o: Json = {}) => message(results, o) as unknown as Parameters<typeof answersOf>[1];
  it('keeps valid answers of its own range only', () => {
    const rows = answersOf('items_1_3', m([answer(1, { confidence: 140.4 }), answer(1, { verdict: 'reject' }), answer(9), answer(2, { verdict: 'maybe' }), answer(3, { network_name: 'Marka' }), null]));
    expect(rows.map((r) => [r.item, r.verdict, r.confidence, r.networkName])).toEqual([[1, 'accept', 100, null], [3, 'accept', 90, 'Marka']]);
  });
  it('discards refused, cut-off and unreadable answers', () => {
    for (const stop of ['refusal', 'max_tokens', 'schema_enforcement_failed']) expect(answersOf('items_1_3', m([answer(1)], { stop_reason: stop }))).toEqual([]);
    expect(answersOf('items_1_3', m(null, { content: [{ type: 'text', text: '{"results": [' }] }))).toEqual([]);
    expect(answersOf('other', m([answer(1)]))).toEqual([]);
  });
});

describe('POST /api/claude', () => {
  it('needs a signed-in user and a key, and asks nobody without them', async () => {
    const calls = network({ rpc: () => null, claude: () => null });
    expect((await call({ action: 'collect' }, '')).status).toBe(401);
    vi.stubEnv('RPWZL_CRM_CLAUDE_API_KEY', '');
    const r = await call({ action: 'start', trial: true });
    expect([r.status, await r.json()]).toEqual([503, { error: 'no_key' }]);
    expect(calls).toEqual([]);
  });

  it('starts a trial: claims the size set by the owner, creates the batch, records it; the user token goes to the database only', async () => {
    const calls = network({
      rpc: (n) => (n === 'ai_claim' ? { runId: 7, items: items(12) } : { ok: true }),
      claude: () => ({ id: 'msgbatch_1', processing_status: 'in_progress' }),
    });
    const r = await call({ action: 'start', trial: true });
    expect(await r.json()).toEqual({ started: 12 });
    expect(calls.map((c) => c.what)).toEqual(['ai_config_get', 'ai_claim', 'POST /V1/MESSAGES/BATCHES', 'ai_started']);
    expect(calls[1]!.body).toEqual({ p_trial: true, p_limit: 50, p_repeat_run: null });
    expect(calls[3]!.body).toEqual({ p_run_id: 7, p_batch_id: 'msgbatch_1', p_model: 'claude-sonnet-5-6', p_effort: 'low', p_rules: 'Apteki odrzucaj.' });
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer user-token');
    expect([...calls[2]!.headers.values()].join(' ')).not.toContain('user-token');
  });

  it('repeats an earlier run with all of its items', async () => {
    const calls = network({ rpc: (n) => (n === 'ai_claim' ? { runId: 8, items: items(2) } : { ok: true }), claude: () => ({ id: 'msgbatch_2', processing_status: 'in_progress' }) });
    expect(await (await call({ action: 'start', trial: true, repeatRun: 7 })).json()).toEqual({ started: 2 });
    expect(calls[1]!.body).toEqual({ p_trial: true, p_limit: 500, p_repeat_run: 7 });
    expect((await call({ action: 'start', trial: true, repeatRun: 'x' })).status).toBe(400);
  });

  it('spends nothing when the database refuses the user', async () => {
    const calls = network({ rpc: () => Response.json({ code: 'CR403', message: 'forbidden' }, { status: 400 }), claude: () => null });
    const r = await call({ action: 'start', trial: true });
    expect(await r.json()).toEqual({ error: 'database', code: 'CR403', message: 'forbidden' });
    expect(calls.every((c) => c.to === 'rpc')).toBe(true);
  });

  it('releases the items when Claude refuses the batch and says why', async () => {
    for (const [res, key] of [[apiError(401, 'authentication_error'), 'bad_key'], [apiError(400, 'invalid_request_error', 'Your credit balance is too low'), 'no_credit'], [apiError(400, 'invalid_request_error'), 'claude_failed']] as const) {
      const calls = network({ rpc: (n) => (n === 'ai_claim' ? { runId: 7, items: items(2) } : { saved: 0 }), claude: () => res });
      expect(await (await call({ action: 'start', trial: false })).json()).toMatchObject({ error: key });
      expect(calls.at(-1)).toMatchObject({ what: 'ai_save', body: { p_run_id: 7, p_rows: [], p_final: true, p_error: key } });
    }
  });

  it('cancels a batch the database could not record', async () => {
    const calls = network({
      rpc: (n) => (n === 'ai_claim' ? { runId: 7, items: items(2) } : Response.json({ code: 'CR409' }, { status: 409 })),
      claude: () => ({ id: 'msgbatch_1', processing_status: 'in_progress' }),
    });
    expect((await call({ action: 'start', trial: true })).status).toBe(502);
    expect(calls.at(-1)!.what).toBe('POST /V1/MESSAGES/BATCHES/MSGBATCH_1/CANCEL');
  });

  it('collects finished batches and leaves running ones', async () => {
    const jsonl = [
      { custom_id: 'items_1_10', result: { type: 'succeeded', message: message([answer(1), answer(2, { verdict: 'reject' })]) } },
      { custom_id: 'items_11_12', result: { type: 'errored', error: { type: 'error', error: { type: 'api_error', message: 'x' } } } },
    ].map((x) => JSON.stringify(x)).join('\n');
    const run = (id: number) => ({ id, trial: true, items: 12, startedAt: '', batchId: `b${id}` });
    const calls = network({
      rpc: (n) => (n === 'ai_status' ? { openRuns: [run(1), run(2)] } : { saved: 2 }),
      claude: (_, path) => (path.endsWith('/results') ? new Response(jsonl) : { id: path.split('/').pop(), processing_status: path.endsWith('b1') ? 'ended' : 'in_progress', results_url: 'https://claude.test/v1/messages/batches/b1/results' }),
    });
    expect(await (await call({ action: 'collect' })).json()).toEqual({ finished: 1, open: 1 });
    const saves = calls.filter((c) => c.what === 'ai_save');
    expect(saves).toHaveLength(1);
    expect(saves[0]!.body).toMatchObject({ p_run_id: 1, p_input_tokens: 100, p_output_tokens: 50, p_final: true, p_error: null });
    expect((saves[0]!.body.p_rows as Json[]).map((r) => [r.item, r.verdict])).toEqual([[1, 'accept'], [2, 'reject']]);
  });

  it('closes a run whose batch no longer exists', async () => {
    const calls = network({
      rpc: (n) => (n === 'ai_status' ? { openRuns: [{ id: 1, batchId: 'b1' }] } : { saved: 0 }),
      claude: () => apiError(404, 'not_found_error'),
    });
    expect(await (await call({ action: 'collect' })).json()).toEqual({ finished: 1, open: 0 });
    expect(calls.at(-1)!.body).toMatchObject({ p_error: 'batch_not_found', p_rows: [] });
  });
});
