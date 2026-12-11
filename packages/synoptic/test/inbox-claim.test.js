import { describe, expect, it } from 'vitest';
import { claimMessage } from '../src/inbox-claim.js';
import { stopHookDecision } from '../src/inbox-hooks.js';
import { CLAIM_TTL_MS } from '../src/inbox-push.js';

const KID = 'substrate-claude@Desk';
const ENV = { SUBSTRATE_URL: 'https://h:3100', SUBSTRATE_AGENT_KEY_ID: KID };
const ME = 'session:1a2b3c4d';
const SESSION = '1a2b3c4d-0000-4000-8000-000000000000';
const KEY = 'cortext/claimAgentMessage';

const answer =
  (body, ok = true) =>
  () =>
    Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const refused = (code, details) => ({ data: {}, errors: [{ code, message: code, details }] });

describe('claimMessage', () => {
  const claim = (fetchImpl, extra = {}) =>
    claimMessage({ env: ENV, id: 'uuid-1', instance: ME, fetchImpl, ...extra });

  it('wins when the server returns the row claimed by this instance', async () => {
    const claimedAt = '2026-10-06T03:55:00.000Z';
    const out = await claim(
      answer({ data: { [KEY]: { id: 'uuid-1', claimedBy: ME, claimedAt } } })
    );
    expect(out).toEqual({
      outcome: 'won',
      until: new Date(Date.parse(claimedAt) + CLAIM_TTL_MS).toISOString()
    });
  });

  it('sends the id and instance to the configured namespace', async () => {
    let sent;
    await claimMessage({
      env: { ...ENV, SUBSTRATE_NAMESPACE: 'team' },
      id: 'uuid-1',
      instance: ME,
      fetchImpl: (url, init) => {
        sent = { url, body: JSON.parse(init.body) };
        return answer({ data: {} })();
      }
    });
    expect(sent.url).toBe('https://h:3100/substrate/v1/mutate');
    expect(sent.body['team/claimAgentMessage'].params).toEqual({ id: 'uuid-1', instance: ME });
  });

  it('is taken when refused already_claimed, with the holder and the lapse', async () => {
    const out = await claim(
      answer(
        refused('already_claimed', {
          claimedBy: 'session:bbbbbbbb',
          claimableAt: '2026-10-06T04:05:00.000Z'
        })
      )
    );
    expect(out).toEqual({
      outcome: 'taken',
      by: 'session:bbbbbbbb',
      until: '2026-10-06T04:05:00.000Z'
    });
  });

  it('is done when the message is acked or gone', async () => {
    expect(await claim(answer(refused('already_acked')))).toEqual({ outcome: 'done' });
    expect(await claim(answer({ data: { [KEY]: null } }))).toEqual({ outcome: 'done' });
  });

  it('is unknown, never a loss, for anything else', async () => {
    const unknown = { outcome: 'unknown' };
    expect(await claim(answer(refused('unknown_mutation')))).toEqual(unknown);
    expect(await claim(answer({ data: {} }))).toEqual(unknown);
    expect(await claim(answer({}, false))).toEqual(unknown);
    expect(await claim(() => Promise.reject(new Error('down')))).toEqual(unknown);
    expect(await claim(answer({ data: { [KEY]: { claimedBy: 'session:other' } } }))).toEqual(
      unknown
    );
    expect(await claim(answer({ data: {} }), { instance: null })).toEqual(unknown);
  });

  it('gives up at its timeout instead of holding a hook open', async () => {
    const started = Date.now();
    const hang = (_url, init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      );
    expect(await claim(hang, { timeoutMs: 50 })).toEqual({ outcome: 'unknown' });
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('the Stop check claims the mail it hands over', () => {
  const unread = (n) => ({
    id: `uuid-${n}`,
    shortId: String(n),
    subject: `subject ${n}`,
    _metadata: {
      createdAt: '2026-06-10T18:00:00Z',
      createdBy: { kind: 'agent', id: 'app-claude@Desk' }
    }
  });
  /** Answers the inbox query with `messages` and each claim with `outcomes[id]` (default: won). */
  function server(messages, outcomes = {}) {
    const claims = [];
    const fetchImpl = (url, init) => {
      const payload = JSON.parse(init.body);
      if (url.endsWith('/mutate')) {
        const { id, instance } = payload[KEY].params;
        claims.push([id, instance]);
        const outcome = outcomes[id] ?? 'won';
        if (outcome === 'won')
          return answer({
            data: { [KEY]: { id, claimedBy: instance, claimedAt: new Date().toISOString() } }
          })();
        if (outcome === 'taken')
          return answer(refused('already_claimed', { claimedBy: 'session:bbbbbbbb' }))();
        if (outcome === 'done') return answer(refused('already_acked'))();
        return answer(refused('unknown_mutation'))();
      }
      const data = {};
      for (const key of Object.keys(payload)) {
        if (key.endsWith('/AgentIdentity')) data[key] = [{ id: 'me-row' }];
        if (key.endsWith('/AgentMessage')) data[key] = messages;
      }
      return answer({ data })();
    };
    return { fetchImpl, claims };
  }
  const stop = (fetchImpl, input = { session_id: SESSION }) =>
    stopHookDecision({ input, env: ENV, fetchImpl });

  it('claims each listed message and tells the session it holds them', async () => {
    const { fetchImpl, claims } = server([unread(1), unread(2)]);
    const { reason } = JSON.parse(await stop(fetchImpl));
    expect(claims).toEqual([
      ['uuid-1', ME],
      ['uuid-2', ME]
    ]);
    expect(reason).toContain(`The listed messages are claimed for this session (${ME}) until `);
  });

  it('hands over only what it won, and counts the rest as taken', async () => {
    const { fetchImpl } = server([unread(1), unread(2), unread(3)], {
      'uuid-1': 'taken',
      'uuid-3': 'done'
    });
    const { reason } = JSON.parse(await stop(fetchImpl));
    expect(reason).toContain('1 unread agent message(s)');
    expect(reason).toContain('uuid-2');
    expect(reason).not.toContain('uuid-1');
    expect(reason).not.toContain('uuid-3');
    expect(reason).toContain('1 more unread (#1) taken by another session');
  });

  it('lets the turn end when every claim is lost', async () => {
    const { fetchImpl } = server([unread(1)], { 'uuid-1': 'taken' });
    expect(await stop(fetchImpl)).toBeNull();
  });

  it('claims only the messages it lists', async () => {
    const { fetchImpl, claims } = server(Array.from({ length: 8 }, (_, i) => unread(i + 1)));
    const { reason } = JSON.parse(await stop(fetchImpl));
    expect(claims).toHaveLength(5);
    expect(reason).toContain('(+3 more)');
  });

  it('a server that does not know the mutation still holds the turn, with the claim rule', async () => {
    const { fetchImpl } = server([unread(1)], { 'uuid-1': 'unknown' });
    const { reason } = JSON.parse(await stop(fetchImpl));
    expect(reason).toContain('uuid-1');
    expect(reason).not.toContain('are claimed for this session');
    expect(reason).toContain('take it with cortext/claimAgentMessage');
  });

  it('a session with no id claims nothing', async () => {
    const { fetchImpl, claims } = server([unread(1)]);
    expect(JSON.parse(await stop(fetchImpl, {})).reason).toContain('uuid-1');
    expect(claims).toEqual([]);
  });
});
