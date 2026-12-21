// claimTodo / releaseTodo: sessions share a kid, so a Todo is taken by the
// `instance` each reports. Exactly one concurrent claim wins; a lapsed one can
// be taken; only the holder releases.
import type { PackEnvelope, SubstrateResponse } from '@mnmal-ai/substrate/sdk';
import {
  compose,
  MemoryDataset,
  MemorySubstrateServer,
  signHs256
} from '@mnmal-ai/substrate/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { TODO_CLAIM_TTL_MS } from '../src/todo-claim.js';
import { buildClaudeForTest } from './_helpers.js';

const NS = 'claude';
const AGENT = 'notes-claude@host-a';
const A = 'session:aaaaaaaa';
const B = 'session:bbbbbbbb';

interface Claimed {
  status: string;
  claimedBy: string | null;
  claimedAt: string | null;
  tags: string[] | null;
}
interface FrameError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

let server: MemorySubstrateServer;
let ds: MemoryDataset;
let stop: () => Promise<void>;
let todoId: string;

async function post(path: string, payload: unknown): Promise<PackEnvelope> {
  const token = signHs256(
    { sub: AGENT, exp: Math.floor(Date.now() / 1000) + 3600, capabilities: ['read', 'mutate'] },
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

const FIELDS = { id: true, status: true, claimedBy: true, claimedAt: true, tags: true };
const mutate = (name: string, params: Record<string, unknown>) =>
  post('/substrate/v1/mutate', { [`${NS}/${name}`]: { params, fields: FIELDS } });
const claim = (instance: string) => mutate('claimTodo', { id: todoId, instance });
const release = (instance: string) => mutate('releaseTodo', { id: todoId, instance });
const result = (env: PackEnvelope, name: string) =>
  env.data?.[`${NS}/${name}`] as Claimed | undefined;
const won = (env: PackEnvelope) => result(env, 'claimTodo');
const refusal = (env: PackEnvelope) => (env.errors as FrameError[] | undefined)?.[0];
const stored = async () =>
  (await ds.read('Todo', { id: todoId })).rows[0] as Record<string, unknown>;
const ageClaim = (msAgo: number) =>
  ds.conditionalUpdate('Todo', todoId, {}, { claimedAt: new Date(Date.now() - msAgo) });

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
  const created = await mutate('createTodo', {
    title: 't',
    area: 'a',
    priority: 'medium',
    tags: ['keep', 'session:cccccccc']
  });
  expect(created.errors).toBeUndefined();
  todoId = (created.data[`${NS}/createTodo`] as { id: string }).id;
});

afterEach(() => stop());

it('two sessions racing for one Todo: exactly one wins, the other is told who', async () => {
  const results = await Promise.all([claim(A), claim(B)]);
  const winners = results.filter((r) => won(r) !== undefined);
  const losers = results.filter((r) => refusal(r) !== undefined);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  const holder = won(winners[0]!)!.claimedBy;
  expect([A, B]).toContain(holder);
  expect(refusal(losers[0]!)).toMatchObject({
    code: 'already_claimed',
    details: { claimedBy: holder }
  });
});

it('a claim that loses between its read and its write is refused with the winner', async () => {
  const original = ds.conditionalUpdate.bind(ds);
  let raced = false;
  ds.conditionalUpdate = async (type, id, match, updates, actor, now) => {
    if (!raced && type === 'Todo' && updates.claimedBy === B) {
      raced = true;
      await original(type, id, {}, { claimedBy: A, claimedAt: new Date() }, actor);
    }
    return original(type, id, match, updates, actor, now);
  };
  expect(refusal(await claim(B))).toMatchObject({
    code: 'already_claimed',
    details: { claimedBy: A }
  });
  expect(raced).toBe(true);
});

it('a claim sets in_progress and replaces session tags with the holder', async () => {
  const env = await claim(A);
  expect(env.errors).toBeUndefined();
  expect(won(env)).toMatchObject({ status: 'in_progress', claimedBy: A, tags: ['keep'] });
});

it('the holder claiming again renews, and still holds against another session', async () => {
  expect(won(await claim(A))?.claimedBy).toBe(A);
  await ageClaim(TODO_CLAIM_TTL_MS - 60_000);
  const again = await claim(A);
  expect(again.errors).toBeUndefined();
  expect(Date.parse(won(again)!.claimedAt!)).toBeGreaterThan(Date.now() - 60_000);
  expect(refusal(await claim(B))?.code).toBe('already_claimed');
});

it('a lapsed claim can be taken by another session', async () => {
  expect(won(await claim(A))?.claimedBy).toBe(A);
  await ageClaim(TODO_CLAIM_TTL_MS - 60_000);
  expect(refusal(await claim(B))?.code).toBe('already_claimed');
  await ageClaim(TODO_CLAIM_TTL_MS + 1000);
  const env = await claim(B);
  expect(env.errors).toBeUndefined();
  expect(won(env)?.claimedBy).toBe(B);
});

it('a closed Todo cannot be claimed', async () => {
  await mutate('updateTodo', { id: todoId, status: 'closed', resolution: 'completed' });
  expect(refusal(await claim(A))?.code).toBe('already_closed');
});

it('instance is required', async () => {
  const env = await mutate('claimTodo', { id: todoId });
  expect(refusal(env)?.code).toBe('missing_instance');
});

it('the holder releases: unclaimed, and an in_progress Todo goes back to open', async () => {
  await claim(A);
  const env = await release(A);
  expect(env.errors).toBeUndefined();
  expect(result(env, 'releaseTodo')).toMatchObject({ status: 'open', claimedBy: null });
});

it('a release keeps a status a person set meanwhile', async () => {
  await claim(A);
  await mutate('updateTodo', { id: todoId, status: 'blocked' });
  const env = await release(A);
  expect(result(env, 'releaseTodo')).toMatchObject({ status: 'blocked', claimedBy: null });
});

it('another session cannot release a fresh claim, but may release a lapsed one', async () => {
  await claim(A);
  expect(refusal(await release(B))).toMatchObject({
    code: 'not_holder',
    details: { claimedBy: A }
  });
  await ageClaim(TODO_CLAIM_TTL_MS + 1000);
  const env = await release(B);
  expect(env.errors).toBeUndefined();
  expect((await stored()).claimedBy ?? null).toBeNull();
});

it('releasing an unclaimed Todo changes nothing', async () => {
  const env = await release(A);
  expect(env.errors).toBeUndefined();
  expect(result(env, 'releaseTodo')?.status).toBe('open');
  expect(result(env, 'releaseTodo')?.claimedBy ?? null).toBeNull();
});

it('claimedAt cannot be written through updateTodo', async () => {
  const env = await mutate('updateTodo', { id: todoId, claimedAt: new Date().toISOString() });
  expect(env.errors).toBeDefined();
});

it('act: claim Todo #N and release Todo #N call the mutations', async () => {
  const shortId = (await stored()).shortId;
  const act = (sketch: string) =>
    post('/substrate/v1/act', { sketch, namespace: NS }) as unknown as Promise<{ ok: boolean }>;
  expect(await act(`claim Todo #${shortId} instance=${A}`)).toMatchObject({ ok: true });
  expect((await stored()).claimedBy).toBe(A);
  expect(await act(`release Todo #${shortId} instance=${A}`)).toMatchObject({ ok: true });
  expect((await stored()).claimedBy ?? null).toBeNull();
});
