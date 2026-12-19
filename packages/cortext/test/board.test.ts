// The board namespace: a read-only view of some projects' Todos, the only surface a board's key is
// granted. These tests compose a real server and check what each key reaches and what a row carries.

import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { compose, MemoryDataset, MemorySubstrateServer } from '@mnmal-ai/substrate/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { buildClaudeForTest } from './_helpers.js';

const AGENT = 'agent-a@host-a.example';
const BOARD = 'board-reader@board.example.net';
/** A key as docs/board.md has the operator register it. BOARD may also mutate, to prove there is nothing to mutate. */
const READ_ONLY = 'board-read-only@board.example.net';
const NOW = new Date('2026-12-18T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

type Out = Record<string, unknown>;
interface Envelope {
  data?: Record<string, Out[]>;
  errors?: Array<{ code: string; message: string }>;
  _pagination?: Record<string, { hasMore: boolean; nextCursor?: string }>;
}
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
  await stop?.();
  stop = null;
});

/** One EdDSA key per identity: its `_system/Key` row carries the namespace grant, the token only names the kid. */
async function setup(boardProjects: string[] | null = ['alpha', 'beta']) {
  const grants: Record<string, { namespaces: string; capabilities: string }> = {
    [AGENT]: { namespaces: 'cortext', capabilities: 'read,mutate' },
    [BOARD]: { namespaces: 'cortext-board', capabilities: 'read,mutate' },
    [READ_ONLY]: { namespaces: 'cortext-board', capabilities: 'read' }
  };
  const privateKeys = new Map<string, KeyObject>();
  const system = new MemoryDataset({ namespace: '_system' });
  await system.write(
    'Key',
    Object.entries(grants).map(([kid, g], i) => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      privateKeys.set(kid, privateKey);
      return {
        id: `k${i}`,
        kid,
        algorithm: 'EdDSA',
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        ...g,
        revokedAt: null
      };
    })
  );
  const cortext = new MemoryDataset({ namespace: 'cortext' });
  const server = new MemorySubstrateServer();
  const composed = await compose({
    server,
    dataset: new MemoryDataset({ namespace: 'default' }),
    datasets: {
      _system: system,
      cortext,
      architecture: new MemoryDataset({ namespace: 'architecture' }),
      'cortext-board': new MemoryDataset({ namespace: 'cortext-board' })
    },
    coordinators: [
      buildClaudeForTest(
        { namespace: 'cortext', boardProjects: boardProjects ?? undefined },
        { relay: { now: () => NOW } }
      )
    ],
    auth: { keys: [], mode: 'attribute' }
  });
  await server.start();
  stop = () => composed.stop();

  const token = (kid: string) => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid }));
    const body = b64url(
      JSON.stringify({
        sub: kid,
        iat: now,
        exp: now + 3600,
        ns: ['*'],
        capabilities: ['read', 'mutate']
      })
    );
    const sig = sign(null, Buffer.from(`${head}.${body}`), privateKeys.get(kid) as KeyObject);
    return `${head}.${body}.${b64url(sig)}`;
  };
  const post = async (path: string, payload: unknown, kid?: string): Promise<Envelope> => {
    const res = await server.inject({
      method: 'POST',
      path,
      headers: {
        'content-type': 'application/json',
        ...(kid !== undefined ? { authorization: `Bearer ${token(kid)}` } : {})
      },
      body: Buffer.from(JSON.stringify(payload))
    });
    return JSON.parse(Buffer.from(res.body as Uint8Array).toString('utf8')) as Envelope;
  };
  const query = (frame: unknown, kid?: string) => post('/substrate/v1/query', frame, kid);
  const mutate = (frame: unknown, kid?: string) => post('/substrate/v1/mutate', frame, kid);
  /** The board's Todos for `params`, as the board's key reads them. */
  const board = (params: Record<string, unknown> = {}, fields: unknown = { number: true }) =>
    query({ 'cortext-board/Todo': { params, fields } }, BOARD);
  const numbers = async (params: Record<string, unknown> = {}) =>
    ((await board(params)).data?.['cortext-board/Todo'] ?? [])
      .map((r) => r.number as number)
      .sort((a, b) => a - b);
  return { query, mutate, board, numbers, cortext };
}

const todo = (shortId: number, extra: Record<string, unknown> = {}) => ({
  id: `t${shortId}`,
  shortId,
  title: `Todo ${shortId}`,
  area: 'area',
  priority: 'medium',
  status: 'open',
  archived: false,
  project: 'alpha',
  ...extra
});

const ALL_FIELDS = {
  id: true,
  number: true,
  title: true,
  area: true,
  priority: true,
  status: true,
  resolution: true,
  project: true,
  owner: true,
  session: true,
  blockedBy: true,
  changedAt: true
};

describe('board namespace boundary', () => {
  it('registers no board namespace without boardProjects', async () => {
    const { query } = await setup(null);
    const res = await query({ 'cortext-board/Todo': { params: {}, fields: { id: true } } }, BOARD);
    expect(res.errors?.[0]?.code).toBe('unknown_namespace');
  });

  it('refuses a board key on cortext/Todo', async () => {
    const { query } = await setup();
    const res = await query({ 'cortext/Todo': { params: {}, fields: { id: true } } }, BOARD);
    expect(res.errors?.[0]?.code).toBe('unauthorized_namespace');
  });

  it('lets a key row with only cortext-board and read do that alone', async () => {
    const { query, mutate, cortext } = await setup();
    await cortext.write('Todo', [todo(1)]);
    const fields = { id: true };
    const res = await query({ 'cortext-board/Todo': { params: {}, fields } }, READ_ONLY);
    expect(res.errors).toBeUndefined();
    expect(res.data?.['cortext-board/Todo']).toEqual([{ id: 't1' }]);
    for (const type of ['Todo', 'Memory', 'Decision', 'SessionLog', 'AgentMessage']) {
      const refused = await query({ [`cortext/${type}`]: { params: {}, fields } }, READ_ONLY);
      expect(refused.errors?.[0]?.code).toBe('unauthorized_namespace');
    }
    const write = await mutate(
      { 'cortext/updateTodo': { params: { id: 't1', title: 'x' }, fields } },
      READ_ONLY
    );
    // Refused before dispatch, for the missing capability.
    expect(write).toMatchObject({ code: 'forbidden', required: 'mutate' });
    expect((await cortext.read('Todo', {})).rows.map((r) => r.title)).toEqual(['Todo 1']);
  });

  it('refuses a read without a key, although cortext reads are open', async () => {
    const { query } = await setup();
    const res = await query({ 'cortext-board/Todo': { params: {}, fields: { id: true } } });
    expect(res.data?.['cortext-board/Todo']).toBeUndefined();
    expect(res.errors?.[0]?.code).toBe('policy_denied');
  });

  it.each(['createTodo', 'updateTodo', 'deleteTodo'])('has no %s mutation', async (name) => {
    const { mutate, cortext } = await setup();
    await cortext.write('Todo', [todo(1)]);
    const res = await mutate(
      { [`cortext-board/${name}`]: { params: { id: 't1', title: 'x' }, fields: { id: true } } },
      BOARD
    );
    expect(res.errors).toHaveLength(1);
    expect((await cortext.read('Todo', {})).rows.map((r) => r.title)).toEqual(['Todo 1']);
  });

  it('refuses a walk into cortext', async () => {
    const { query, cortext } = await setup();
    await cortext.write('Todo', [todo(1)]);
    const res = await query(
      {
        'cortext-board/Todo': {
          params: {
            where: { _walk: { in: 'cortext/Todo.owner', where: { title: { contains: 'T' } } } }
          },
          fields: { id: true }
        }
      },
      BOARD
    );
    expect(res.data?.['cortext-board/Todo']).toBeUndefined();
    expect(res.errors).toHaveLength(1);
  });
});

describe('board Todo fields', () => {
  it('carries the board fields, with the owner as a kid and the session from its tag', async () => {
    const { board, cortext } = await setup();
    await cortext.write('AgentIdentity', [
      { id: 'i1', kid: AGENT, host: 'host-a.example', active: true }
    ]);
    await cortext.write(
      'Todo',
      [
        todo(7, {
          status: 'blocked',
          priority: 'high',
          owner: 'i1',
          tags: ['private tag', 'session:ab12cd34'],
          blockedBy: 'waits for #9, then Sam at host-a.example says yes to #12 and #9'
        })
      ],
      { now: daysAgo(1) }
    );
    const res = await board({}, ALL_FIELDS);
    expect(res.errors).toBeUndefined();
    expect(res.data?.['cortext-board/Todo']).toEqual([
      {
        id: 't7',
        number: 7,
        title: 'Todo 7',
        area: 'area',
        priority: 'high',
        status: 'blocked',
        resolution: null,
        project: 'alpha',
        owner: AGENT,
        session: 'ab12cd34',
        blockedBy: [9, 12],
        changedAt: daysAgo(1).toISOString()
      }
    ]);
  });

  it('answers null or an empty list where a Todo says nothing', async () => {
    const { board, cortext } = await setup();
    await cortext.write('Todo', [todo(1, { tags: ['session:not a session'] })]);
    const res = await board({}, { owner: true, session: true, blockedBy: true, resolution: true });
    expect(res.data?.['cortext-board/Todo']).toEqual([
      { owner: null, session: null, blockedBy: [], resolution: null }
    ]);
  });

  it('never carries notes, body, revisitWhen, tags or the text of blockedBy', async () => {
    const { board, cortext } = await setup();
    const secret = 'SECRET';
    await cortext.write('Todo', [
      todo(1, {
        notes: secret,
        body: secret,
        revisitWhen: secret,
        tags: [secret],
        blockedBy: secret
      })
    ]);
    const res = await board(
      {},
      { ...ALL_FIELDS, notes: true, body: true, revisitWhen: true, tags: true }
    );
    expect(res.data?.['cortext-board/Todo']).toHaveLength(1);
    expect(JSON.stringify(res.data)).not.toContain(secret);
  });
});

describe('board Todo rows', () => {
  it('shows only the listed projects', async () => {
    const { numbers, cortext } = await setup(['alpha']);
    await cortext.write('Todo', [
      todo(1),
      todo(2, { project: 'other' }),
      todo(3, { project: null })
    ]);
    expect(await numbers()).toEqual([1]);
  });

  it('shows what is not closed, and what was closed in the last 7 days, archived or not', async () => {
    const { numbers, cortext } = await setup();
    const closed = { status: 'closed', resolution: 'completed' };
    await cortext.write(
      'Todo',
      [todo(1), todo(2, { status: 'deferred', archived: true }), todo(3, closed)],
      { now: daysAgo(30) }
    );
    await cortext.write('Todo', [todo(4, closed)], { now: daysAgo(8) });
    await cortext.write('Todo', [todo(5, closed), todo(6, { ...closed, archived: true })], {
      now: daysAgo(6)
    });
    expect(await numbers()).toEqual([1, 2, 5, 6]);
  });
});

describe('board Todo filters and pages', () => {
  it('filters by project and by status', async () => {
    const { numbers, cortext } = await setup();
    await cortext.write('Todo', [
      todo(1),
      todo(2, { status: 'blocked' }),
      todo(3, { project: 'beta' })
    ]);
    expect(await numbers({ where: { project: { eq: 'alpha' } } })).toEqual([1, 2]);
    expect(await numbers({ where: { project: { in: ['beta'] } } })).toEqual([3]);
    expect(await numbers({ where: { status: { eq: 'blocked' } } })).toEqual([2]);
    expect(
      await numbers({ where: { project: { eq: 'alpha' }, status: { in: ['open'] } } })
    ).toEqual([1]);
  });

  it('cannot be widened to a project that is not listed', async () => {
    const { numbers, cortext } = await setup(['alpha']);
    await cortext.write('Todo', [todo(1), todo(2, { project: 'other' })]);
    expect(await numbers({ where: { project: { eq: 'other' } } })).toEqual([]);
    expect(await numbers({ where: { project: { in: ['alpha', 'other'] } } })).toEqual([1]);
  });

  it.each([
    ['another field', { where: { title: { eq: 'Todo 1' } } }],
    ['another operator', { where: { project: { neq: 'alpha' } } }],
    ['a combinator', { where: { OR: [{ project: { eq: 'alpha' } }] } }],
    ['another order', { orderBy: [{ title: 'asc' }] }],
    ['a read by id', { id: 't1' }]
  ])('refuses %s instead of ignoring it', async (_what, params) => {
    const { board, cortext } = await setup();
    await cortext.write('Todo', [todo(1)]);
    const res = await board(params);
    expect(res.data?.['cortext-board/Todo']).toBeUndefined();
    expect(res.errors?.[0]?.code).toBe('unsupported_board_read');
  });

  it('pages newest change first, each Todo once', async () => {
    const { board, cortext } = await setup();
    for (const n of [1, 2, 3, 4, 5]) {
      await cortext.write('Todo', [todo(n)], { now: daysAgo(10 - n) });
    }
    const seen: unknown[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const res = await board({ limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      expect(res.errors).toBeUndefined();
      seen.push(...(res.data?.['cortext-board/Todo'] ?? []).map((r) => r.number));
      const page = res._pagination?.['cortext-board/Todo'];
      if (page?.hasMore !== true) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([5, 4, 3, 2, 1]);
  });
});
