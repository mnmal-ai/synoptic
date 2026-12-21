/**
 * claimTodo on Postgres: of many concurrent claims on one Todo exactly one wins, and a lapsed claim
 * is taken over by exactly one of the sessions that try. Runs in a schema of its own, rebuilt each
 * run.
 */

import type { RequestContext } from '@mnmal-ai/substrate/sdk';
import {
  compose,
  MemorySubstrateServer,
  PgDataset,
  PgEdgesStore,
  pgTestSchemaName,
  pgTestSchemaUrl,
  recreatePgTestSchema,
  runMigrations
} from '@mnmal-ai/substrate/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORTEXT_NAMESPACE as NS } from '../src/kernel/cortext-namespace.js';
import { TODO_CLAIM_TTL_MS } from '../src/todo-claim.js';
import { buildClaudeForTest } from './_helpers.js';

const POSTGRES_URL = process.env.POSTGRES_URL;
const PACKAGE = 'cortext-todo-claim';
const AGENT = 'agent-a@host-a.example';
const SESSIONS = Array.from({ length: 12 }, (_, i) => `session:${String(i).padStart(8, '0')}`);

async function openStore(url: string): Promise<ReturnType<typeof postgres>> {
  await recreatePgTestSchema(url, pgTestSchemaName(PACKAGE));
  const sql = postgres(pgTestSchemaUrl(url, PACKAGE), { onnotice: () => {} });
  await runMigrations(sql);
  return sql;
}

const store = POSTGRES_URL ? await openStore(POSTGRES_URL) : undefined;

describe.skipIf(store === undefined)('claimTodo on Postgres', () => {
  const sql = store as ReturnType<typeof postgres>;
  let composed: Awaited<ReturnType<typeof compose>>;

  beforeAll(async () => {
    const coordinator = buildClaudeForTest({ namespace: NS });
    const types = coordinator.namespaces?.[0]?.types ?? {};
    const edgesStore = new PgEdgesStore({ sql });
    composed = await compose({
      server: new MemorySubstrateServer(),
      dataset: new PgDataset({
        namespace: 'default',
        sql,
        edgesStore,
        typeDefLookup: (type, namespace) => (namespace === NS ? types[type] : undefined)
      }),
      edges: edgesStore,
      coordinators: [coordinator],
      systemActor: 'test'
    });
    const storage = { indexes: 'unique', newFields: 'column' } as const;
    for (const type of Object.keys(types)) await dataset().ensureTypeStorage?.(type, storage);
  }, 120_000);

  afterAll(async () => {
    await composed?.stop();
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${pgTestSchemaName(PACKAGE)}" CASCADE`);
    await sql.end({ timeout: 5 });
  });

  function dataset() {
    const ds = composed.engine.datasetFor(NS);
    if (ds === undefined) throw new Error('no cortext dataset');
    return ds;
  }
  const ctx = {
    identity: { id: AGENT, agentKeyId: AGENT, grants: { [NS]: ['read', 'mutate'] } }
  } as Partial<RequestContext> as RequestContext;
  const mutate = (name: string, params: Record<string, unknown>) =>
    composed.engine.mutate({
      frame: { [`${NS}/${name}`]: { params, fields: { id: true, claimedBy: true } } },
      ctx
    });
  async function create(): Promise<string> {
    const env = await mutate('createTodo', { title: 't', area: 'a', priority: 'low' });
    expect(env.errors ?? []).toEqual([]);
    return (env.data[`${NS}/createTodo`] as { id: string }).id;
  }
  /** Every session claims at once; returns the winners' instances and the refusals. */
  async function race(id: string) {
    const envelopes = await Promise.all(
      SESSIONS.map((instance) => mutate('claimTodo', { id, instance }))
    );
    return {
      winners: envelopes.flatMap((e) => {
        const row = e.data?.[`${NS}/claimTodo`] as { claimedBy: string } | undefined;
        return row ? [row.claimedBy] : [];
      }),
      refusals: envelopes.flatMap(
        (e) => (e.errors ?? []) as { code: string; details?: { claimedBy?: string } }[]
      )
    };
  }
  const holder = async (id: string) => (await dataset().read('Todo', { id })).rows[0]?.claimedBy;

  it('one of many concurrent claims wins and the rest are told who', async () => {
    const id = await create();
    const { winners, refusals } = await race(id);
    expect(winners).toHaveLength(1);
    expect(refusals).toHaveLength(SESSIONS.length - 1);
    expect(new Set(refusals.map((r) => r.code))).toEqual(new Set(['already_claimed']));
    expect(new Set(refusals.map((r) => r.details?.claimedBy))).toEqual(new Set(winners));
    expect(await holder(id)).toBe(winners[0]);
  });

  it('a lapsed claim is taken over by exactly one session, a live one by none', async () => {
    const id = await create();
    const first = await mutate('claimTodo', { id, instance: 'session:dead0000' });
    expect(first.errors ?? []).toEqual([]);

    const live = await race(id);
    expect(live.winners).toEqual([]);
    expect(await holder(id)).toBe('session:dead0000');

    const lapsed = new Date(Date.now() - TODO_CLAIM_TTL_MS - 1000);
    await dataset().conditionalUpdate('Todo', id, {}, { claimedAt: lapsed });
    const { winners, refusals } = await race(id);
    expect(winners).toHaveLength(1);
    expect(new Set(refusals.map((r) => r.details?.claimedBy))).toEqual(new Set(winners));
    expect(await holder(id)).toBe(winners[0]);
  });
});
