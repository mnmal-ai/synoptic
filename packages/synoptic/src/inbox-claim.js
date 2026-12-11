// Taking a message for one session: the claimAgentMessage call a skin makes before it hands mail to
// a session to act on. Sessions on one identity are all shown the same mail; the server lets one
// claim win.

import { substrateFetch } from '@mnmal-ai/substrate/client';
import { CLAIM_TTL_MS } from './inbox-push.js';

const CLAIM_TIMEOUT_MS = 2000;

/**
 * Claim one message for `instance`. Never throws. The outcome is one of:
 *   - `won`: this session holds it until `until` (a repeat by the holder renews)
 *   - `taken`: another session holds it (`by`, `until`)
 *   - `done`: it is acked or gone, so there is nothing to act on
 *   - `unknown`: the server could not be asked or does not know the mutation. The caller shows
 *     the mail as it would without claims, because a failed claim must not hide mail.
 *
 * @param {{ env: Record<string, string | undefined>, id: string, instance: string | null,
 *   fetchImpl?: typeof substrateFetch, timeoutMs?: number }} opts
 * @returns {Promise<{ outcome: 'won' | 'taken' | 'done' | 'unknown', by?: string, until?: string }>}
 */
export async function claimMessage({
  env,
  id,
  instance,
  fetchImpl = substrateFetch,
  timeoutMs = CLAIM_TIMEOUT_MS
}) {
  const url = env.SUBSTRATE_URL;
  if (!url || !env.SUBSTRATE_AGENT_KEY_ID || !instance || !id) return { outcome: 'unknown' };
  const key = `${env.SUBSTRATE_NAMESPACE ?? 'cortext'}/claimAgentMessage`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${url}/substrate/v1/mutate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        [key]: { params: { id, instance }, fields: { id: true, claimedBy: true, claimedAt: true } }
      }),
      signal: ctl.signal
    });
    if (!res.ok) return { outcome: 'unknown' };
    const json = await res.json();
    // A refused frame is absent from `data`, with the reason in `errors`.
    const error = Array.isArray(json?.errors) ? json.errors[0] : undefined;
    if (error?.code === 'already_claimed') {
      return {
        outcome: 'taken',
        by: String(error.details?.claimedBy ?? 'another session'),
        until: String(error.details?.claimableAt ?? '')
      };
    }
    if (error?.code === 'already_acked') return { outcome: 'done' };
    if (error !== undefined || json?.data === undefined || !(key in json.data)) {
      return { outcome: 'unknown' };
    }
    const row = json.data[key];
    if (row === null) return { outcome: 'done' }; // no such message
    if (row?.claimedBy !== instance) return { outcome: 'unknown' };
    const at = Date.parse(row.claimedAt ?? '');
    return {
      outcome: 'won',
      until: new Date((Number.isNaN(at) ? Date.now() : at) + CLAIM_TTL_MS).toISOString()
    };
  } catch {
    return { outcome: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}
