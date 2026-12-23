// Assessment of the Walidacja queue by Claude (SPEC 4.7a, CONTRACT 5a). The browser calls POST /api/claude with the signed-in
// owner's Supabase token; every database access uses that token and the publishable key, so the RPCs decide who may do what and
// this function holds no database secret. The only secret is RPWZL_CRM_CLAUDE_API_KEY.
//   {"action":"start","trial":true}  claims items, sends them to Claude as one Message Batch; "repeatRun": n = the items of run n again
//   {"action":"collect"}             stores the answers of finished batches
// Model, effort and the owner's own rules come from the database (api.ai_config_get).
// Nothing here approves anything: that is api.ai_apply, with the confidence the owner has set. Register data is never logged.
import Anthropic from '@anthropic-ai/sdk';
import type { AiConfig, AiItem, AiSaveRow, AiStatus } from '../src/lib/contract';
import { ITEMS_PER_REQUEST, MODELS, systemPrompt } from './_claude.js';
import { Refused, bearer, refusal, rpcAs, type Rpc } from './_shared.js';

const RUN_ITEMS = 500;

const SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item: { type: 'integer' },
          verdict: { type: 'string', enum: ['accept', 'reject', 'unsure'] },
          confidence: { type: 'integer' },
          reason: { type: 'string' },
          network_name: { type: ['string', 'null'] },
          fixed_email: { type: ['string', 'null'] },
        },
        required: ['item', 'verdict', 'confidence', 'reason', 'network_name', 'fixed_email'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

/** The error of a Claude API call as a key; the details go to the log without any data. */
function claudeError(e: unknown): Refused {
  if (e instanceof Refused) return e;
  if (e instanceof Anthropic.APIError) {
    console.error('claude: API error', e.status, e.type, e.requestID);
    if (e.type === 'billing_error' || /credit balance/i.test(e.message)) return new Refused(502, 'no_credit');
    if (e.status === 401 || e.status === 403) return new Refused(502, 'bad_key');
    if (e.status === 429 || (e.status ?? 500) >= 500) return new Refused(502, 'claude_busy');
    return new Refused(502, 'claude_failed');
  }
  console.error('claude: unexpected error', e instanceof Error ? e.name : typeof e);
  return new Refused(502, 'claude_failed');
}

export function batchRequests(items: readonly AiItem[], config: Pick<AiConfig, 'model' | 'effort' | 'rules'>): Anthropic.Messages.Batches.BatchCreateParams.Request[] {
  const out: Anthropic.Messages.Batches.BatchCreateParams.Request[] = [];
  for (let i = 0; i < items.length; i += ITEMS_PER_REQUEST) {
    const chunk = items.slice(i, i + ITEMS_PER_REQUEST);
    out.push({
      // the range of item numbers, so that an answer can only touch the items it was asked about
      custom_id: `items_${chunk[0]!.item}_${chunk[chunk.length - 1]!.item}`,
      params: {
        model: config.model,
        // room for the thinking of the higher levels; only what is used is paid for
        max_tokens: config.effort === 'low' || config.effort === 'medium' ? 16_000 : 64_000,
        thinking: { type: 'adaptive' },
        output_config: { effort: config.effort, format: { type: 'json_schema', schema: SCHEMA } },
        system: systemPrompt(config.rules),
        messages: [{ role: 'user', content: JSON.stringify({ items: chunk }) }],
      },
    });
  }
  return out;
}

const VERDICTS = new Set(['accept', 'reject', 'unsure']);

/** Rows of one finished request; [] when the answer is incomplete, refused or malformed (its items can be assessed again). */
export function answersOf(customId: string, message: Pick<Anthropic.Message, 'stop_reason' | 'content'>): AiSaveRow[] {
  const range = /^items_(\d+)_(\d+)$/.exec(customId);
  if (!range || message.stop_reason !== 'end_turn') return [];
  let text = '';
  for (const b of message.content) if (b.type === 'text') text = b.text;
  let results: unknown;
  try {
    results = (JSON.parse(text) as { results?: unknown }).results;
  } catch {
    return [];
  }
  if (!Array.isArray(results)) return [];
  const out = new Map<number, AiSaveRow>();
  for (const r of results as Array<Record<string, unknown> | null>) {
    const item = r?.item;
    if (!r || typeof item !== 'number' || item < Number(range[1]) || item > Number(range[2]) || out.has(item)) continue;
    if (typeof r.verdict !== 'string' || !VERDICTS.has(r.verdict) || typeof r.confidence !== 'number' || !Number.isFinite(r.confidence)) continue;
    out.set(item, {
      item,
      verdict: r.verdict as AiSaveRow['verdict'],
      confidence: Math.max(0, Math.min(100, Math.round(r.confidence))),
      reason: typeof r.reason === 'string' ? r.reason.slice(0, 500) : '',
      networkName: typeof r.network_name === 'string' ? r.network_name : null,
      fixedEmail: typeof r.fixed_email === 'string' ? r.fixed_email : null,
    });
  }
  return [...out.values()];
}

async function start(rpc: Rpc, claude: Anthropic, trial: boolean, repeatRun: number | null): Promise<{ started: number }> {
  const { config } = await rpc('ai_config_get', {});
  if (!MODELS.some((m) => m.id === config.model)) throw new Refused(400, 'unknown_model');
  const claim = await rpc('ai_claim', { p_trial: trial, p_limit: trial && repeatRun === null ? config.trialItems : RUN_ITEMS, p_repeat_run: repeatRun });
  if (claim.runId === null) return { started: 0 };
  const release = (error: string) => rpc('ai_save', { p_run_id: claim.runId!, p_rows: [], p_input_tokens: 0, p_output_tokens: 0, p_final: true, p_error: error });
  let batchId: string;
  try {
    batchId = (await claude.messages.batches.create({ requests: batchRequests(claim.items, config) })).id;
  } catch (e) {
    const err = claudeError(e);
    await release(err.key);
    throw err;
  }
  try {
    await rpc('ai_started', { p_run_id: claim.runId, p_batch_id: batchId, p_model: config.model, p_effort: config.effort, p_rules: config.rules });
  } catch (e) {
    // the database does not know the batch, so nobody would collect it: do not pay for it
    await claude.messages.batches.cancel(batchId).catch(() => undefined);
    throw e;
  }
  return { started: claim.items.length };
}

async function collectRun(rpc: Rpc, claude: Anthropic, run: AiStatus['openRuns'][number]): Promise<boolean> {
  let input = 0;
  let output = 0;
  let failed: string | null = null;
  const rows: AiSaveRow[] = [];
  try {
    const batch = await claude.messages.batches.retrieve(run.batchId);
    if (batch.processing_status !== 'ended') return false;
    for await (const r of await claude.messages.batches.results(run.batchId)) {
      if (r.result.type !== 'succeeded') {
        failed ??= r.result.type === 'errored' ? r.result.error.error.type : r.result.type;
        continue;
      }
      const m = r.result.message;
      input += m.usage.input_tokens + (m.usage.cache_creation_input_tokens ?? 0) + (m.usage.cache_read_input_tokens ?? 0);
      output += m.usage.output_tokens;
      const answers = answersOf(r.custom_id, m);
      if (answers.length === 0) failed ??= m.stop_reason === 'end_turn' ? 'unreadable_answer' : (m.stop_reason ?? 'unknown');
      rows.push(...answers);
    }
  } catch (e) {
    // a batch that no longer exists would keep the run open for ever
    if (!(e instanceof Anthropic.NotFoundError)) throw claudeError(e);
    failed = 'batch_not_found';
  }
  await rpc('ai_save', { p_run_id: run.id, p_rows: rows, p_input_tokens: input, p_output_tokens: output, p_final: true, p_error: rows.length === 0 ? (failed ?? 'no_answers') : null });
  return true;
}

export async function POST(request: Request): Promise<Response> {
  try {
    const authorization = bearer(request);
    const body = (await request.json().catch(() => null)) as { action?: unknown; trial?: unknown; repeatRun?: unknown } | null;
    const apiKey = process.env.RPWZL_CRM_CLAUDE_API_KEY;
    if (!apiKey) throw new Refused(503, 'no_key');
    const rpc = rpcAs(authorization);
    const claude = new Anthropic({ apiKey });
    if (body?.action === 'start' && typeof body.trial === 'boolean' && (body.repeatRun == null || Number.isInteger(body.repeatRun))) {
      return Response.json(await start(rpc, claude, body.trial, (body.repeatRun as number | null | undefined) ?? null));
    }
    if (body?.action === 'collect') {
      const { openRuns } = await rpc('ai_status', {});
      let finished = 0;
      for (const run of openRuns) if (await collectRun(rpc, claude, run)) finished++;
      return Response.json({ finished, open: openRuns.length - finished });
    }
    throw new Refused(400, 'bad_request');
  } catch (e) {
    const err = claudeError(e);
    return refusal(err);
  }
}
