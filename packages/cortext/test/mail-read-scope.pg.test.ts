/**
 * Who may read mail, on Postgres: rows, counts and walks. Runs in a schema of
 * its own, rebuilt each run.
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
import { buildClaudeForTest } from './_helpers.js';

const POSTGRES_URL = process.env.POSTGRES_URL;
const PACKAGE = 'cortext-mail-read-scope';
const RECIPIENT = 'agent-a@host-a.example';
const SENDER = 'agent-b@host-a.example';
const STRANGER = 'agent-c@host-a.example';
const OPERATOR = 'ops@host-a.example';
const MAIL = `${NS}/AgentMessage`;

async function openStore(url: string): Promise<ReturnType<typeof postgres>> {
  await recreatePgTestSchema(url, pgTestSchemaName(PACKAGE));
  const sql = postgres(pgTestSchemaUrl(url, PACKAGE), { onnotice: () => {} });
  await runMigrations(sql);
  return sql;
}

const store = POSTGRES_URL ? await openStore(POSTGRES_URL) : undefined;

describe.skipIf(store === undefined)('mail reads on Postgres', () => {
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
    await dataset().write('AgentIdentity', [
      { kid: RECIPIENT, host: 'host-a.example', active: true },
      { kid: SENDER, host: 'host-a.example', active: true },
      { kid: STRANGER, host: 'host-a.example', active: true }
    ]);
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
  const as = (kid: string) =>
    ({
      identity: {
        id: kid,
        agentKeyId: kid,
        grants: { [NS]: kid === OPERATOR ? ['read', 'mutate', 'admin'] : ['read', 'mutate'] }
      }
    }) as Partial<RequestContext> as RequestContext;
  const query = (kid: string, frame: Record<string, unknown>) =>
    composed.engine.query({ frame: frame as never, ctx: as(kid) });

  it('shows a message to its sender, recipient and an operator only', async () => {
    const sent = await composed.engine.mutate({
      frame: {
        [`${NS}/sendAgentMessage`]: {
          params: { to: RECIPIENT, subject: 's', body: 'secret' },
          fields: { id: true }
        }
      },
      ctx: as(SENDER)
    });
    expect(sent.errors ?? []).toEqual([]);
    const frame = { [MAIL]: { params: {}, fields: { body: true } } };
    for (const kid of [SENDER, RECIPIENT, OPERATOR])
      expect((await query(kid, frame)).data[MAIL], kid).toMatchObject([{ body: 'secret' }]);
    expect((await query(STRANGER, frame)).data[MAIL]).toEqual([]);
  });

  it('answers a count or a walk over mail for an operator only', async () => {
    const count = { [MAIL]: { params: { count: true } } };
    const walk = {
      [`${NS}/AgentIdentity`]: {
        params: {
          where: { _walk: { in: `${MAIL}.recipient`, where: { body: { eq: 'secret' } } } }
        },
        fields: { kid: true }
      }
    };
    for (const frame of [count, walk]) {
      expect((await query(OPERATOR, frame)).errors ?? []).toEqual([]);
      for (const kid of [RECIPIENT, STRANGER])
        expect((await query(kid, frame)).errors?.[0]?.code, kid).toBe('row_policy_blocks_walk');
    }
  });
});
