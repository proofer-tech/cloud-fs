// MCP session ids. Requests may land on different serverless instances, so the
// id is self-checking: a sealed blob naming its owner. Per-session state (cwd,
// workspace, queue) is keyed by the `sid` inside it.
import { randomUUID } from 'node:crypto';
import { nowSec, seal, unseal } from '../server/crypto.js';

const SESSION_TTL = 60 * 60 * 24 * 30;

export function issueSessionId(sub: string): string {
  return seal('session', { sid: randomUUID(), sub, exp: nowSec() + SESSION_TTL });
}

/** The session's sid, or null if the id is forged, expired or someone else's. */
export function readSessionId(header: string, sub: string): string | null {
  const s = unseal<{ sid: string; sub: string; exp: number }>('session', header);
  return s && s.sub === sub && s.exp >= nowSec() ? s.sid : null;
}
