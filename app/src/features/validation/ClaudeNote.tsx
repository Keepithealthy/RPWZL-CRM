import type { AiAnswer } from '../../lib/contract';
import { ERROR_KEY_TEXT_PL } from '../../lib/contract';
import { Badge } from '../../components/common';
import { confidenceTone } from './grouping';

const REFUSED_PL: Record<string, string> = {
  several_networks: 'te konta należą już do różnych sieci',
  nothing_to_split: 'nie wiadomo, który wpis wydzielić',
};

/** Claude's answer: what it would decide, how sure it is and why. */
export function ClaudeNote({ ai, verdictText }: { ai: AiAnswer; verdictText: { accept: string; reject: string } }) {
  const verdict = ai.verdict === 'unsure' ? 'nie wiem, sprawdź sam(a)' : verdictText[ai.verdict];
  return (
    <div className="val-claude" role="note" aria-label="Ocena Claude">
      <strong>{ai.state === 'applied' ? 'Zdecydował Claude' : 'Claude'}:</strong> {verdict}{' '}
      <Badge tone={confidenceTone(ai.confidence)}>pewność {ai.confidence}</Badge>
      {ai.state === 'undone' ? <> <Badge>decyzja cofnięta</Badge></> : null}
      {ai.reason ? <div>{ai.reason}</div> : null}
      {ai.networkName ? <div className="muted">Proponowana nazwa sieci: {ai.networkName}</div> : null}
      {ai.fixedEmail ? <div>Poprawny e-mail: {ai.fixedEmail}</div> : null}
      {ai.error ? <div className="val-warn">Nie zatwierdzono automatycznie: {REFUSED_PL[ai.error] ?? ERROR_KEY_TEXT_PL[ai.error] ?? 'reguły CRM wymagają decyzji człowieka'}.</div> : null}
    </div>
  );
}
