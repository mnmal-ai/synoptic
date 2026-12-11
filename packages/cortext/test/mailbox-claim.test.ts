// Two sessions share one kid and are handed the same mail. claimAgentMessage
// lets exactly one of them take it; the other is refused and told who holds it.
import type { PackEnvelope, SubstrateResponse } from '@mnmal-ai/substrate/sdk';
import {
  compose,
  MemoryDataset,
  MemorySubstrateServer,
  signHs256
} from '@mnmal-ai/substrate/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CLAIM_TTL_MS } from '../src/mailbox.js';
import { buildClaudeForTest } from './_helpers.js';

const NS = 'claude';
const RECIPIENT = 'notes-claude@host-a';
const SENDER = 'sender-claude@host-a';
const A = 'session:aaaaaaaa';
const B = 'session:bbbbbbbb';

interface Claimed {
  claimedBy: string;
  claimedAt: string;
}
interface FrameError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

let server: MemorySubstrateServer;
let ds: MemoryDataset;
let stop: () => Promise<void>;
let msgId: string;

async function post(path: string, sub: string, payload: unknown): Promise<PackEnvelope> {
  const token = signHs256(
    { sub, exp: Math.floor(Date.now() / 1000) + 3600, capabilities: ['read', 'mutate'] },
    'test-secret',
    { kid: 'test' }
  );
  const res: SubstrateResponse = await server.inject({
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: Buffer.from(JSON.stringify(payload))
  });
  const b = res.body;
  return JSON.parse(typeof b === 'string' ? b : Buffer.from(b as Uint8Array).toString('utf8'));
}

const mutate = (sub: string, name: string, params: Record<string, unknown>) =>
  post('/substrate/v1/mutate', sub, {
    [`${NS}/${name}`]: {
      params,
      fields: { id: true, status: true, claimedBy: true, claimedAt: true }
    }
  });

const claim = (instance: string, sub = RECIPIENT) =>
  mutate(sub, 'claimAgentMessage', { id: msgId, instance });

const won = (env: PackEnvelope) => env.data?.[`${NS}/claimAgentMessage`] as Claimed | undefined;
const refusal = (env: PackEnvelope) => (env.errors as FrameError[] | undefined)?.[0];

beforeEach(async () => {
  server = new MemorySubstrateServer();
  ds = new MemoryDataset({ namespace: NS });
  const composed = await compose({
    server,
    dataset: new MemoryDataset({ namespace: 'default' }),
    datasets: { [NS]: ds, architecture: new MemoryDataset({ namespace: 'architecture' }) },
    coordinators: [buildClaudeForTest({ namespace: NS })],
    auth: { keys: [{ kid: 'test', alg: 'HS256', publicKey: 'test-secret' }], mode: 'attribute' }
  });
  stop = () => composed.stop();
  await server.start();
  for (const kid of [RECIPIENT, SENDER]) {
    const env = await mutate(kid, 'createAgentIdentity', { kid, host: 'host-a' });
    expect(env.errors).toBeUndefined();
  }
  const sent = await mutate(SENDER, 'sendAgentMessage', { to: RECIPIENT, subject: 's', body: 'b' });
  expect(sent.errors).toBeUndefined();
  msgId = (sent.data[`${NS}/sendAgentMessage`] as { id: string }[])[0]!.id;
});

afterEach(() => stop());

it('two sessions racing for one message: exactly one wins, the other is told who', async () => {
  const results = await Promise.all([claim(A), claim(B)]);
  const winners = results.filter((r) => won(r) !== undefined);
  const losers = results.filter((r) => refusal(r) !== undefined);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  const holder = won(winners[0]!)!.claimedBy;
  expect([A, B]).toContain(holder);
  const err = refusal(losers[0]!)!;
  expect(err.code).toBe('already_claimed');
  expect(err.details?.claimedBy).toBe(holder);
  expect(err.message).toContain(holder);
});

it('a claim that loses between its read and its write is refused with the winner', async () => {
  // Session A's claim lands after B's read saw the message unclaimed.
  const original = ds.conditionalUpdate.bind(ds);
  let raced = false;
  ds.conditionalUpdate = async (type, id, match, updates, actor, now) => {
    if (!raced && type === 'AgentMessage' && updates.claimedBy === B) {
      raced = true;
      await original(type, id, {}, { claimedBy: A, claimedAt: new Date() }, actor);
    }
    return original(type, id, match, updates, actor, now);
  };
  const env = await claim(B);
  expect(raced).toBe(true);
  expect(refusal(env)).toMatchObject({ code: 'already_claimed', details: { claimedBy: A } });
});

it('the holder claiming again renews its claim, and it still holds against another session', async () => {
  expect(won(await claim(A))?.claimedBy).toBe(A);
  // Nine minutes in: a claim made now must outlast the first one.
  const nineMinutesAgo = new Date(Date.now() - CLAIM_TTL_MS + 60_000);
  await ds.conditionalUpdate('AgentMessage', msgId, {}, { claimedAt: nineMinutesAgo });
  const again = await claim(A);
  expect(again.errors).toBeUndefined();
  expect(won(again)?.claimedBy).toBe(A);
  expect(Date.parse(won(again)!.claimedAt)).toBeGreaterThan(nineMinutesAgo.getTime() + 60_000);
  expect(refusal(await claim(B))).toMatchObject({
    code: 'already_claimed',
    details: { claimedBy: A }
  });
});

it('a claim older than the expiry can be taken by another session', async () => {
  expect(won(await claim(A))?.claimedBy).toBe(A);
  const justInside = new Date(Date.now() - CLAIM_TTL_MS + 60_000);
  await ds.conditionalUpdate('AgentMessage', msgId, {}, { claimedAt: justInside });
  expect(refusal(await claim(B))?.code).toBe('already_claimed');

  const expired = new Date(Date.now() - CLAIM_TTL_MS - 1000);
  await ds.conditionalUpdate('AgentMessage', msgId, {}, { claimedAt: expired });
  const env = await claim(B);
  expect(env.errors).toBeUndefined();
  expect(won(env)?.claimedBy).toBe(B);
  expect(Date.parse(won(env)!.claimedAt)).toBeGreaterThan(expired.getTime());
});

it('an acked message cannot be claimed', async () => {
  expect((await mutate(RECIPIENT, 'ackAgentMessage', { id: msgId })).errors).toBeUndefined();
  expect(refusal(await claim(A))).toMatchObject({
    code: 'already_acked',
    details: { ackedBy: RECIPIENT }
  });
});

it('only the recipient may claim, and instance is required', async () => {
  expect(refusal(await claim(A, SENDER))?.code).toBe('not_recipient');
  expect(refusal(await mutate(RECIPIENT, 'claimAgentMessage', { id: msgId }))?.code).toBe(
    'missing_instance'
  );
});

it('claimedBy and claimedAt cannot be written through updateAgentMessage', async () => {
  const env = await mutate(RECIPIENT, 'updateAgentMessage', { id: msgId, claimedBy: A });
  expect(env.errors).toBeDefined();
  const { rows } = await ds.read('AgentMessage', { id: msgId });
  expect(rows[0]?.claimedBy ?? null).toBeNull();
});

it('act: claim AgentMessage #N instance=… calls the mutation', async () => {
  const { rows } = await ds.read('AgentMessage', { id: msgId });
  const reply = (await post('/substrate/v1/act', RECIPIENT, {
    sketch: `claim AgentMessage #${rows[0]?.shortId} instance=${A}`,
    namespace: NS
  })) as unknown as { ok: boolean };
  expect(reply).toMatchObject({ ok: true });
  const after = await ds.read('AgentMessage', { id: msgId });
  expect(after.rows[0]?.claimedBy).toBe(A);
});
