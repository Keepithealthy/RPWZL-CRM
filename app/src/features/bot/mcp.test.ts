// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST, TOOLS, argumentProblem } from '../../../api/mcp';

type Json = Record<string, unknown>;
const BASIC = `Basic ${Buffer.from('bot@example.test:tajne:hasło').toString('base64')}`;
let calls: Array<{ path: string; body: Json; auth: string | null }>;
let rpc: (name: string, args: Json) => Response;

beforeEach(() => {
  calls = [];
  rpc = () => Response.json({ ok: true });
  vi.stubEnv('VITE_SUPABASE_URL', 'https://db.test');
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'pk');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', vi.fn(async (u: string, init: RequestInit) => {
    const path = new URL(u).pathname;
    const body = JSON.parse(String(init.body)) as Json;
    calls.push({ path, body, auth: new Headers(init.headers).get('authorization') });
    if (path === '/auth/v1/token') return body.password === 'tajne:hasło' ? Response.json({ access_token: 'bot-token', expires_in: 3600 }) : Response.json({}, { status: 400 });
    return rpc(path.split('/').pop()!, body);
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const send = async (body: unknown, headers: Record<string, string> = {}) => {
  const res = await POST(new Request('https://crm.test/api/mcp', { method: 'POST', headers: { authorization: BASIC, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return { status: res.status, body: (res.status === 202 ? null : await res.json()) as { result?: Json; error?: { code: number; message: string; data?: Json } } };
};
const legacy = (method: string, params: Json = {}, id: unknown = 1) => send({ jsonrpc: '2.0', id, method, params });
const V = '2026-07-28';
const modern = (method: string, params: Json = {}, headers: Record<string, string> = {}) =>
  send({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': V } } }, { 'mcp-protocol-version': V, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}), ...headers });
const text = (r: Awaited<ReturnType<typeof send>>) => (r.body.result!.content as Array<{ text: string }>)[0]!.text;

describe('protocol', () => {
  it('works with a client that starts with initialize', async () => {
    const r = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    expect(r.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rpwzl-crm' } });
    expect((r.body.result!.instructions as string).length).toBeLessThanOrEqual(2000);
    expect((await legacy('initialize', { protocolVersion: '1999-01-01' })).body.result!.protocolVersion).toBe('2025-11-25');
    expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await legacy('tools/list')).body.result).not.toHaveProperty('resultType');
  });
  it('works with a stateless client of the current protocol', async () => {
    expect((await modern('server/discover')).body.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining([V, '2025-11-25']) as unknown });
    const list = (await modern('tools/list')).body.result!;
    expect(list.resultType).toBe('complete');
    expect((list.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
  });
  it('refuses headers that do not match the body, unknown versions and methods, pages and other verbs', async () => {
    expect((await modern('tools/list', {}, { 'mcp-method': 'tools/call' })).body.error!.code).toBe(-32020);
    expect((await modern('tools/call', { name: 'crm_status' }, { 'mcp-name': 'get_lead' })).body.error!.code).toBe(-32020);
    const other = await send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } }, { 'mcp-protocol-version': '2030-01-01' });
    expect([other.status, other.body.error]).toMatchObject([400, { code: -32022, data: { requested: '2030-01-01' } }]);
    const unknown = await legacy('resources/list');
    expect([unknown.status, unknown.body.error!.code]).toEqual([404, -32601]);
    expect((await send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await send('{')).body.error!.code).toBe(-32700);
    expect(GET().status).toBe(405);
  });
  it('signs in once and reports a wrong password', async () => {
    await legacy('ping'); await legacy('ping');
    expect(calls.filter((c) => c.path === '/auth/v1/token').length).toBeLessThanOrEqual(1);
    for (const authorization of ['', 'Basic !!', `Basic ${Buffer.from('bot@example.test:zle').toString('base64')}`]) expect((await send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization })).status).toBe(401);
  });
});

describe('tools', () => {
  it('calls the RPC with the token of the bot', async () => {
    const r = await legacy('tools/call', { name: 'update_lead', arguments: { leadId: 5, nextStepAt: null } });
    expect(r.body.result!.isError).toBe(false);
    expect(calls.at(-1)).toMatchObject({ path: '/rest/v1/rpc/bot_lead_update', auth: 'Bearer bot-token', body: { p_entry_id: 5, p_patch: { nextStepAt: null } } });
  });
  it('says what is wrong with the arguments without asking the database', async () => {
    const n = calls.length;
    const r = await legacy('tools/call', { name: 'get_lead', arguments: { leadId: '5' } });
    expect([r.body.result!.isError, text(r)]).toEqual([true, 'Invalid arguments: leadId must be integer']);
    expect(calls.slice(n).filter((c) => c.path.includes('rpc'))).toEqual([]);
    const write = TOOLS.find((t) => t.name === 'write_message')!;
    expect(argumentProblem(write, { leadId: 1, kind: 'fax', body: 'x' })).toMatch('kind must be one of');
    expect(argumentProblem(write, { leadId: 1, kind: 'sms' })).toBe('body is required');
    expect(argumentProblem(write, { leadId: 1, kind: 'sms', body: 'x', constructor: 'y' })).toMatch('unknown argument');
    expect((await legacy('tools/call', { name: 'delete_lead' })).body.error!.code).toBe(-32602);
  });
  it("passes on the database's reason and tells a draft from a sent message", async () => {
    rpc = () => Response.json({ code: 'CR403', message: 'bot_limit', details: 'the daily limit of changes is used up' }, { status: 400 });
    const refused = await legacy('tools/call', { name: 'add_note', arguments: { leadId: 5, text: 'x' } });
    expect([refused.body.result!.isError, text(refused)]).toEqual([true, 'Refused: bot_limit: the daily limit of changes is used up']);
    rpc = () => Response.json({ id: 3, state: 'draft' });
    expect(text(await legacy('tools/call', { name: 'write_message', arguments: { leadId: 5, kind: 'sms', body: 'x' } }))).toContain('NOT been sent');
  });
});
