/**
 * The board's read on Postgres: its row rule, filters and paging as SQL against typed columns, where
 * the memory store evaluates them in process. Runs in a schema of its own, rebuilt each run.
 */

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
import { CORTEXT_NAMESPACE } from '../src/kernel/cortext-namespace.js';
import { buildClaudeForTest } from './_helpers.js';

const POSTGRES_URL = process.env.POSTGRES_URL;
const PACKAGE = 'cortext-board';
const KEY = 'cortext-board/Todo';
const NOW = new Date('2026-12-18T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const AGENT = 'agent-a@host-a.example';
const BOARD = { id: 'board-reader@board.example.net', grants: { 'cortext-board': ['read'] } };
const WRITER = 'board-writer@board.example.net';

async function openStore(url: string): Promise<ReturnType<typeof postgres>> {
  await recreatePgTestSchema(url, pgTestSchemaName(PACKAGE));
  const sql = postgres(pgTestSchemaUrl(url, PACKAGE), { onnotice: () => {} });
  await runMigrations(sql);
  return sql;
}

const store = POSTGRES_URL ? await openStore(POSTGRES_URL) : undefined;

describe.skipIf(store === undefined)('the board on Postgres', () => {
  const sql = store as ReturnType<typeof postgres>;
  let composed: Awaited<ReturnType<typeof compose>>;

  const read = (params: Record<string, unknown> = {}) =>
    composed.engine.query({
      frame: { [KEY]: { params, fields: { title: true, owner: true, changedAt: true } } } as never,
      ctx: { identity: BOARD, headers: {}, meta: {} } as never
    });
  const titles = async (params: Record<string, unknown> = {}) => {
    const res = await read(params);
    expect(res.errors).toBeUndefined();
    return ((res.data?.[KEY] ?? []) as Array<{ title: string }>).map((r) => r.title);
  };

  beforeAll(async () => {
    const coordinator = buildClaudeForTest(
      { namespace: CORTEXT_NAMESPACE, boardProjects: ['alpha', 'beta'] },
      { relay: { now: () => NOW } }
    );
    const types = coordinator.namespaces?.[0]?.types ?? {};
    const edgesStore = new PgEdgesStore({ sql });
    const server = new MemorySubstrateServer();
    composed = await compose({
      server,
      dataset: new PgDataset({
        namespace: 'default',
        sql,
        edgesStore,
        typeDefLookup: (type, namespace) =>
          namespace === CORTEXT_NAMESPACE ? types[type] : undefined
      }),
      edges: edgesStore,
      coordinators: [coordinator],
      systemActor: 'test'
    });
    await server.start();
    const ds = composed.engine.datasetFor(CORTEXT_NAMESPACE);
    if (ds === undefined) throw new Error('no cortext dataset');
    for (const type of Object.keys(types)) {
      await ds.ensureTypeStorage?.(type, { indexes: 'unique', newFields: 'column' });
    }
    const todo = (title: string, extra: Record<string, unknown> = {}) => ({
      title,
      area: 'area',
      priority: 'medium',
      status: 'open',
      archived: false,
      project: 'alpha',
      ...extra
    });
    const closed = { status: 'closed', resolution: 'completed', archived: true };
    const { ids } = await ds.write('AgentIdentity', [
      { kid: AGENT, host: 'host-a.example', active: true }
    ]);
    await ds.write('Todo', [todo('old open'), todo('no project', { project: null })], {
      now: daysAgo(30)
    });
    await ds.write('Todo', [todo('closed 8 days ago', closed)], { now: daysAgo(8) });
    await ds.write('Todo', [todo('closed 6 days ago', closed)], { now: daysAgo(6) });
    // One instant for three rows, so a page boundary falls inside a tie.
    await ds.write(
      'Todo',
      [
        todo('tie a', { owner: ids[0] }),
        todo('tie b', { status: 'blocked' }),
        todo('tie c', { project: 'beta' }),
        todo('unlisted', { project: 'other' })
      ],
      { now: daysAgo(1) }
    );
  }, 120_000);

  afterAll(async () => {
    await composed?.stop();
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${pgTestSchemaName(PACKAGE)}" CASCADE`);
    await sql.end({ timeout: 5 });
  });

  it('shows open Todos and recently closed ones of the listed projects', async () => {
    expect((await titles()).sort()).toEqual([
      'closed 6 days ago',
      'old open',
      'tie a',
      'tie b',
      'tie c'
    ]);
  });

  it('filters by project and status', async () => {
    expect(await titles({ where: { project: { eq: 'beta' } } })).toEqual(['tie c']);
    expect(await titles({ where: { project: { in: ['other'] } } })).toEqual([]);
    expect(await titles({ where: { status: { in: ['blocked', 'closed'] } } })).toEqual([
      'tie b',
      'closed 6 days ago'
    ]);
  });

  it('pages through Todos changed at one instant, each once', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const res = await read({ limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      expect(res.errors).toBeUndefined();
      seen.push(...((res.data?.[KEY] ?? []) as Array<{ title: string }>).map((r) => r.title));
      const page = res._pagination?.[KEY];
      if (page?.hasMore !== true) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(5);
    expect(seen.slice(0, 3).sort()).toEqual(['tie a', 'tie b', 'tie c']);
    expect(seen.slice(3)).toEqual(['closed 6 days ago', 'old open']);
  });

  it('resolves the owner and the change date', async () => {
    const res = await read({ where: { project: { eq: 'alpha' }, status: { eq: 'open' } } });
    expect(res.data?.[KEY]).toMatchObject([
      { title: 'tie a', owner: AGENT, changedAt: daysAgo(1).toISOString() },
      { title: 'old open', owner: null, changedAt: daysAgo(30).toISOString() }
    ]);
  });

  it('carries the number a created Todo was given', async () => {
    const key = `${CORTEXT_NAMESPACE}/createTodo`;
    const params = {
      title: 'created',
      area: 'area',
      priority: 'low',
      status: 'deferred',
      project: 'beta'
    };
    const made = await composed.engine.mutate({
      frame: { [key]: { params, fields: { shortId: true } } } as never,
      ctx: {
        identity: { id: AGENT, agentKeyId: AGENT, grants: { [CORTEXT_NAMESPACE]: ['mutate'] } },
        headers: {},
        meta: {}
      } as never
    });
    expect(made.errors).toBeUndefined();
    const shortId = (made.data?.[key] as { shortId: number } | undefined)?.shortId;
    expect(shortId).toBeGreaterThan(0);
    const res = await read({ where: { status: { eq: 'deferred' } } });
    expect(res.data?.[KEY]).toMatchObject([{ title: 'created', number: shortId }]);
  });

  it('runs board actions in the frame transaction, and concurrent ones lose no notes line', async () => {
    const action = (name: string, params: Record<string, unknown>) =>
      composed.engine.mutate({
        frame: {
          [`cortext-board/${name}`]: { params, fields: { number: true, priority: true } }
        } as never,
        ctx: {
          identity: {
            id: WRITER,
            agentKeyId: WRITER,
            grants: { 'cortext-board': ['read', 'mutate'] }
          },
          headers: {},
          meta: {}
        } as never
      });
    const made = await action('createTodo', {
      project: 'beta',
      title: 'from the board',
      area: 'area',
      priority: 'low',
      by: 'Sam'
    });
    expect(made.errors).toBeUndefined();
    const number = (made.data?.['cortext-board/createTodo'] as { number: number } | undefined)
      ?.number;
    expect(number).toBeGreaterThan(0);

    // Six people change the area at once. Each change reads the area under the row lock, so the
    // notes lines form one chain: every line starts from the area the line before it set.
    const changes = await Promise.all(
      [0, 1, 2, 3, 4, 5].map((i) =>
        action('changeTodo', { project: 'beta', number, area: `a${i}`, by: `person ${i}` })
      )
    );
    for (const env of changes) expect(env.errors).toBeUndefined();

    const ds = composed.engine.datasetFor(CORTEXT_NAMESPACE);
    const { rows } = (await ds?.read('Todo', {
      where: { title: { eq: 'from the board' } },
      limit: 2
    })) ?? { rows: [] };
    expect(rows).toHaveLength(1);
    expect(rows[0]?._metadata?.createdBy).toEqual({ kind: 'agent', id: WRITER });
    const [first, ...lines] = String(rows[0]?.notes).split('\n');
    expect(first).toBe('2026-12-18T12:00Z Sam via the board: created');
    expect(lines).toHaveLength(6);
    let area = 'area';
    for (const line of lines) {
      const m = / area (\S+) to (a\d)$/.exec(line);
      expect(m?.[1]).toBe(area);
      area = m?.[2] ?? '';
    }
    expect(rows[0]?.area).toBe(area);

    // Four people add a note at once. Each appends under the row lock, so all four are kept.
    const notes = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        action('addTodoNote', { project: 'beta', number, text: `note ${i}`, by: `person ${i}` })
      )
    );
    for (const env of notes) expect(env.errors).toBeUndefined();
    const after = (await ds?.read('Todo', { where: { id: { eq: rows[0]?.id } }, limit: 1 })) ?? {
      rows: []
    };
    const added = String(after.rows[0]?.notes)
      .split('\n')
      .filter((l) => l.includes('via the board: note: '));
    expect(added.map((l) => l.replace(/.*note: /, '')).sort()).toEqual([
      'note 0',
      'note 1',
      'note 2',
      'note 3'
    ]);
  });
});
