// The team's side of the mailbox (CONTRACT 5b): Vercel function, called by the CRM in the browser with the user's own token.
//   {"action":"send","id":7,"to":"…","subject":"…","body":"…"}  sends a draft with exactly this text
//   {"action":"sync"}                                           looks for answers from leads
//   {"action":"authorize","redirectUri":"…","state":"…"}        the address of Google's consent page (owner)
//   {"action":"connect","code":"…","redirectUri":"…"}           stores the mailbox after the consent (owner)
//   {"action":"disconnect"}                                     forgets it (owner)
import { connect, consentUrl, revoke, sendClaimed, syncMailbox } from './_gmail.js';
import { Refused, bearer, refusal, rpcAs } from './_shared.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const rpc = rpcAs(bearer(request));
    const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const text = (k: string): string => {
      const v = body[k];
      if (typeof v !== 'string') throw new Refused(400, 'bad_request');
      return v;
    };
    switch (body.action) {
      case 'send': {
        if (!Number.isInteger(body.id)) throw new Refused(400, 'bad_request');
        return Response.json(await sendClaimed(rpc, await rpc('message_claim', { p_id: body.id as number, p_patch: { to: text('to'), subject: text('subject'), body: text('body') } })));
      }
      case 'sync': return Response.json(await syncMailbox(rpc));
      case 'authorize': return Response.json({ url: consentUrl(text('redirectUri'), text('state')) });
      case 'connect': {
        const box = await connect(text('code'), text('redirectUri'));
        await rpc('mailbox_set', { p_address: box.address, p_token_enc: box.tokenEnc });
        return Response.json({ address: box.address });
      }
      case 'disconnect': {
        const box = await rpc('mailbox_use', { p_sync: false });
        await rpc('mailbox_set', { p_address: null, p_token_enc: null }); // refuses anyone but the owner
        if (box) await revoke(box.tokenEnc);
        return Response.json({ ok: true });
      }
      default: throw new Refused(400, 'bad_request');
    }
  } catch (err) {
    if (err instanceof Refused) return refusal(err);
    console.error('mail:', err instanceof Error ? err.message : 'unknown error');
    return Response.json({ error: 'internal' }, { status: 500 });
  }
}
