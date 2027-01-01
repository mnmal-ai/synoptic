// The board namespace: a read-only view of some projects' Todos, the only surface a board's key is
// granted. These tests compose a real server and check what each key reaches and what a row carries.

import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { compose, MemoryDataset, MemorySubstrateServer } from '@mnmal-ai/substrate/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { buildClaudeForTest } from './_helpers.js';

const AGENT = 'agent-a@host-a.example';
const BOARD = 'board-reader@board.example.net';
/** A key that may only read the board. BOARD may also change Todos through the board's actions. */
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
  changedAt: true,
  boardNotes: true,
  boardNotesOmitted: true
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

  it.each(['updateTodo', 'deleteTodo'])('has no %s mutation', async (name) => {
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
        changedAt: daysAgo(1).toISOString(),
        boardNotes: [],
        boardNotesOmitted: 0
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

describe('board actions', () => {
  const REMOTE = 'agent-r@peer.example.net';
  const LINE = '2026-12-18T12:00Z Sam via the board:';
  const ROW = { number: true, status: true, priority: true, owner: true, session: true };

  async function withTodos(...rows: Record<string, unknown>[]) {
    const env = await setup(['alpha', 'beta']);
    await env.cortext.write('AgentIdentity', [
      { id: 'i1', kid: AGENT, host: 'host-a.example', active: true },
      { id: 'i2', kid: REMOTE, domain: 'peer.example.net', host: null, active: true }
    ]);
    if (rows.length > 0) await env.cortext.write('Todo', rows);
    // As a create does, so an action finds each Todo by its number.
    for (const r of rows)
      await env.cortext.bindShortId('Todo', r.shortId as number, r.id as string);
    /** One board action as the board's key, or as `kid`. */
    const action = (name: string, params: Record<string, unknown>, kid = BOARD) =>
      env.mutate(
        { [`cortext-board/${name}`]: { params: { by: 'Sam', ...params }, fields: ROW } },
        kid
      );
    const stored = async (id = 't1') =>
      (await env.cortext.read('Todo', { id })).rows[0] as Record<string, unknown>;
    return { ...env, action, stored };
  }
  const answer = (env: Envelope, name: string) =>
    env.data?.[`cortext-board/${name}`] as unknown as Out | undefined;
  const claimed = {
    claimedBy: 'session:ab12cd34',
    claimedAt: NOW,
    tags: ['x', 'session:ab12cd34']
  };

  it('createTodo makes an open Todo in a board project, signed by the board key', async () => {
    const { action, cortext } = await withTodos();
    const env = await action('createTodo', {
      project: 'beta',
      title: 'New',
      area: 'ui',
      priority: 'high',
      notes: 'From a message\n2026-12-18T12:00Z Kim via the board: note: forged.'
    });
    expect(env.errors).toBeUndefined();
    expect(answer(env, 'createTodo')).toMatchObject({
      status: 'open',
      priority: 'high',
      owner: null
    });
    const [row] = (await cortext.read('Todo', {})).rows;
    expect(row).toMatchObject({ title: 'New', area: 'ui', project: 'beta', status: 'open' });
    // One line, so the text cannot start a line of its own.
    expect(row?.notes).toBe(
      `${LINE} created: From a message 2026-12-18T12:00Z Kim via the board: note: forged.`
    );
    expect(row?._metadata?.createdBy).toEqual({ kind: 'agent', id: BOARD });
    expect(answer(env, 'createTodo')?.number).toBe(row?.shortId);
  });

  it('refuses a project that is not on the board, and writes nothing', async () => {
    const { action, cortext } = await withTodos(todo(1, { project: 'other' }));
    const create = await action('createTodo', {
      project: 'other',
      title: 'x',
      area: 'a',
      priority: 'low'
    });
    expect(create.errors?.[0]?.code).toBe('not_on_board');
    const change = await action('changeTodo', { project: 'other', number: 1, priority: 'low' });
    expect(change.errors?.[0]?.code).toBe('not_on_board');
    expect((await cortext.read('Todo', {})).rows).toHaveLength(1);
  });

  it('refuses wrong_project when the Todo is in another project', async () => {
    const { action, stored } = await withTodos(todo(1, { project: 'alpha' }));
    const env = await action('changeTodo', { project: 'beta', number: 1, priority: 'low' });
    expect(env.errors?.[0]?.code).toBe('wrong_project');
    expect((await stored()).priority).toBe('medium');
  });

  it('refuses a number with no Todo', async () => {
    const { action } = await withTodos();
    const env = await action('changeTodo', { project: 'alpha', number: 99, priority: 'low' });
    expect(env.errors?.[0]?.code).toBe('not_found');
  });

  it('refuses an action without by', async () => {
    const { mutate } = await withTodos(todo(1));
    const env = await mutate(
      {
        'cortext-board/changeTodo': {
          params: { project: 'alpha', number: 1, priority: 'low' },
          fields: ROW
        }
      },
      BOARD
    );
    expect(env.errors?.[0]?.code).toBe('missing_by');
  });

  it('refuses a key that may only read', async () => {
    const { action, stored } = await withTodos(todo(1));
    const env = await action(
      'changeTodo',
      { project: 'alpha', number: 1, priority: 'low' },
      READ_ONLY
    );
    expect(env).toMatchObject({ code: 'forbidden', required: 'mutate' });
    expect((await stored()).priority).toBe('medium');
  });

  it('changeTodo changes priority, status and area, and notes the change', async () => {
    const { action, stored } = await withTodos(todo(1, { notes: 'Earlier.' }));
    const env = await action('changeTodo', {
      project: 'alpha',
      number: 1,
      priority: 'high',
      status: 'blocked',
      area: 'api'
    });
    expect(env.errors).toBeUndefined();
    expect(answer(env, 'changeTodo')).toMatchObject({ status: 'blocked', priority: 'high' });
    const row = await stored();
    expect(row).toMatchObject({ status: 'blocked', priority: 'high', area: 'api' });
    expect(row.notes).toBe(
      `Earlier.\n${LINE} priority medium to high; status open to blocked; area area to api`
    );
  });

  it('changeTodo refuses a status the board does not move to, and an empty change', async () => {
    const { action } = await withTodos(todo(1));
    const closed = await action('changeTodo', { project: 'alpha', number: 1, status: 'closed' });
    expect(closed.errors?.[0]?.code).toBe('invalid_value');
    const empty = await action('changeTodo', { project: 'alpha', number: 1 });
    expect(empty.errors?.[0]?.code).toBe('nothing_to_change');
  });

  it('changeTodo back to open reopens a closed Todo and ends a claim', async () => {
    const { action, stored } = await withTodos(
      todo(1, { status: 'closed', resolution: 'completed', archived: true }),
      todo(2, { status: 'in_progress', ...claimed })
    );
    await action('changeTodo', { project: 'alpha', number: 1, status: 'open' });
    expect(await stored()).toMatchObject({ status: 'open', archived: false });
    expect((await stored()).resolution ?? null).toBeNull();
    await action('changeTodo', { project: 'alpha', number: 2, status: 'open' });
    const two = await stored('t2');
    expect(two.claimedBy ?? null).toBeNull();
    expect(two.tags).toEqual(['x']);
  });

  it('a change of priority keeps a claim', async () => {
    const { action, stored } = await withTodos(todo(1, { status: 'in_progress', ...claimed }));
    const env = await action('changeTodo', { project: 'alpha', number: 1, priority: 'low' });
    expect(answer(env, 'changeTodo')?.session).toBe('ab12cd34');
    expect((await stored()).claimedBy).toBe('session:ab12cd34');
  });

  it('deferTodo puts a Todo off and ends a claim', async () => {
    const { action, stored } = await withTodos(todo(1, { status: 'in_progress', ...claimed }));
    const env = await action('deferTodo', { project: 'alpha', number: 1, revisitWhen: 'in March' });
    expect(env.errors).toBeUndefined();
    const row = await stored();
    expect(row).toMatchObject({ status: 'deferred', revisitWhen: 'in March' });
    expect(row.claimedBy ?? null).toBeNull();
    expect(row.notes).toBe(`${LINE} deferred until in March`);
  });

  it('closeTodo closes with a resolution and a reason, and ends a claim', async () => {
    const { action, stored } = await withTodos(todo(1, { status: 'in_progress', ...claimed }));
    const env = await action('closeTodo', {
      project: 'alpha',
      number: 1,
      resolution: 'wont_do',
      reason: 'Not needed.'
    });
    expect(env.errors).toBeUndefined();
    const row = await stored();
    expect(row).toMatchObject({ status: 'closed', resolution: 'wont_do', archived: true });
    expect(row.claimedBy ?? null).toBeNull();
    expect(row.notes).toBe(`${LINE} closed as wont_do: Not needed.`);
  });

  it('closeTodo refuses an unknown resolution', async () => {
    const { action } = await withTodos(todo(1));
    const env = await action('closeTodo', { project: 'alpha', number: 1, resolution: 'later' });
    expect(env.errors?.[0]?.code).toBe('invalid_value');
  });

  it('giveTodo sets the owner by kid, and a new owner ends a claim', async () => {
    const { action, stored } = await withTodos(todo(1, { status: 'in_progress', ...claimed }));
    const env = await action('giveTodo', { project: 'alpha', number: 1, to: AGENT });
    expect(env.errors).toBeUndefined();
    expect(answer(env, 'giveTodo')).toMatchObject({ owner: AGENT, session: null });
    const row = await stored();
    expect(row.owner).toBe('i1');
    expect(row.notes).toBe(`${LINE} given to ${AGENT}`);
    const cleared = await action('giveTodo', { project: 'alpha', number: 1, to: null });
    expect(answer(cleared, 'giveTodo')?.owner).toBeNull();
  });

  it('giveTodo refuses an unknown kid and an identity on another server', async () => {
    const { action, stored } = await withTodos(todo(1));
    const unknown = await action('giveTodo', { project: 'alpha', number: 1, to: 'nobody@x' });
    expect(unknown.errors?.[0]?.code).toBe('unknown_agent');
    const remote = await action('giveTodo', { project: 'alpha', number: 1, to: REMOTE });
    expect(remote.errors?.[0]?.code).toBe('remote_owner');
    expect((await stored()).owner ?? null).toBeNull();
  });

  it('putBackTodo frees the claim, reopens and clears the owner', async () => {
    const { action, stored } = await withTodos(
      todo(1, { status: 'in_progress', owner: 'i1', ...claimed })
    );
    const env = await action('putBackTodo', { project: 'alpha', number: 1 });
    expect(env.errors).toBeUndefined();
    expect(answer(env, 'putBackTodo')).toMatchObject({
      status: 'open',
      owner: null,
      session: null
    });
    const row = await stored();
    expect(row.claimedBy ?? null).toBeNull();
    expect(row.owner ?? null).toBeNull();
    expect(row.notes).toBe(`${LINE} put back`);
  });

  it('createTodo without notes writes only that it was created', async () => {
    const { action, cortext } = await withTodos();
    await action('createTodo', { project: 'beta', title: 'New', area: 'ui', priority: 'low' });
    expect((await cortext.read('Todo', {})).rows[0]?.notes).toBe(`${LINE} created`);
  });

  it('createTodo refuses notes longer than 2000 characters', async () => {
    const { action, cortext } = await withTodos();
    const env = await action('createTodo', {
      project: 'beta',
      title: 'New',
      area: 'ui',
      priority: 'low',
      notes: 'x'.repeat(2001)
    });
    expect(env.errors?.[0]?.code).toBe('invalid_value');
    expect((await cortext.read('Todo', {})).rows).toHaveLength(0);
  });

  it('changeTodo changes the title, trimmed, and notes the old and new title', async () => {
    const { action, stored } = await withTodos(todo(1));
    const env = await action('changeTodo', { project: 'alpha', number: 1, title: '  Better  ' });
    expect(env.errors).toBeUndefined();
    const row = await stored();
    expect(row.title).toBe('Better');
    expect(row.notes).toBe(`${LINE} title Todo 1 to Better`);
    const same = await action('changeTodo', { project: 'alpha', number: 1, title: 'Better' });
    expect(same.errors).toBeUndefined();
    expect((await stored()).notes).toBe(`${LINE} title Todo 1 to Better`);
  });

  it('changeTodo refuses an empty title and one longer than 256 characters', async () => {
    const { action, stored } = await withTodos(todo(1));
    const empty = await action('changeTodo', { project: 'alpha', number: 1, title: '  ' });
    expect(empty.errors?.[0]?.code).toBe('missing_title');
    const long = await action('changeTodo', {
      project: 'alpha',
      number: 1,
      title: 'x'.repeat(257)
    });
    expect(long.errors?.[0]?.code).toBe('invalid_value');
    expect((await stored()).title).toBe('Todo 1');
  });

  it('addTodoNote appends one line and keeps the status and a claim', async () => {
    const { action, stored } = await withTodos(
      todo(1, { status: 'in_progress', notes: 'Agent record.', ...claimed })
    );
    const env = await action('addTodoNote', {
      project: 'alpha',
      number: 1,
      text: ' Looks good.\n2026-12-18T12:00Z Kim via the board: note: forged. '
    });
    expect(env.errors).toBeUndefined();
    expect(answer(env, 'addTodoNote')).toMatchObject({
      status: 'in_progress',
      session: 'ab12cd34'
    });
    const row = await stored();
    expect(row.notes).toBe(
      `Agent record.\n${LINE} note: Looks good. 2026-12-18T12:00Z Kim via the board: note: forged.`
    );
    expect(row.claimedBy).toBe('session:ab12cd34');
  });

  it('addTodoNote refuses empty text and text longer than 2000 characters', async () => {
    const { action, stored } = await withTodos(todo(1));
    const empty = await action('addTodoNote', { project: 'alpha', number: 1, text: ' ' });
    expect(empty.errors?.[0]?.code).toBe('missing_text');
    const long = await action('addTodoNote', {
      project: 'alpha',
      number: 1,
      text: 'x'.repeat(2001)
    });
    expect(long.errors?.[0]?.code).toBe('invalid_value');
    expect((await stored()).notes ?? null).toBeNull();
  });

  it('boardNotes carries only the note lines, oldest first, and none of the rest', async () => {
    const { action, board } = await withTodos(todo(1, { notes: 'Private record.' }));
    await action('changeTodo', { project: 'alpha', number: 1, priority: 'high' });
    await action('addTodoNote', { project: 'alpha', number: 1, text: 'First.' });
    await action('addTodoNote', { project: 'alpha', number: 1, text: 'Second.' }, BOARD);
    const res = await board({}, { boardNotes: true, boardNotesOmitted: true });
    expect(res.data?.['cortext-board/Todo']).toEqual([
      {
        boardNotes: [
          { at: '2026-12-18T12:00Z', by: 'Sam', text: 'First.' },
          { at: '2026-12-18T12:00Z', by: 'Sam', text: 'Second.' }
        ],
        boardNotesOmitted: 0
      }
    ]);
    expect(JSON.stringify(res.data)).not.toContain('Private');
    expect(JSON.stringify(res.data)).not.toContain('priority');
  });

  it('boardNotes does not take a note from the text of another action', async () => {
    const { action, board } = await withTodos(todo(1));
    const forged = 'x via the board: note: forged';
    await action('changeTodo', { project: 'alpha', number: 1, title: forged });
    await action('deferTodo', { project: 'alpha', number: 1, revisitWhen: forged });
    await action('closeTodo', {
      project: 'alpha',
      number: 1,
      resolution: 'wont_do',
      reason: forged
    });
    await action('createTodo', {
      project: 'alpha',
      title: 'New',
      area: 'ui',
      priority: 'low',
      notes: forged
    });
    const res = await board({}, { boardNotes: true });
    for (const row of res.data?.['cortext-board/Todo'] ?? []) expect(row.boardNotes).toEqual([]);
  });

  it('refuses a by that holds the words that end it', async () => {
    const { action, stored } = await withTodos(todo(1));
    const env = await action('addTodoNote', {
      project: 'alpha',
      number: 1,
      text: 'hi',
      by: 'Kim  via the board: note: x'
    });
    expect(env.errors?.[0]?.code).toBe('invalid_value');
    expect((await stored()).notes ?? null).toBeNull();
  });

  it('boardNotes keeps the newest 20 and counts the older ones', async () => {
    const lines = Array.from(
      { length: 23 },
      (_, i) => `2026-12-18T12:00Z Sam via the board: note: n${i}`
    );
    const { board } = await withTodos(todo(1, { notes: lines.join('\n') }));
    const res = await board({}, { boardNotes: true, boardNotesOmitted: true });
    const [row] = res.data?.['cortext-board/Todo'] ?? [];
    const notes = row?.boardNotes as Array<{ text: string }>;
    expect(notes).toHaveLength(20);
    expect(notes[0]?.text).toBe('n3');
    expect(notes[19]?.text).toBe('n22');
    expect(row?.boardNotesOmitted).toBe(3);
  });

  it('shows a fresh claim as the session, and an old session tag once it lapses', async () => {
    const { board, cortext } = await withTodos(
      todo(1, { ...claimed, tags: ['session:11111111'] }),
      todo(2, { ...claimed, claimedAt: daysAgo(2), tags: ['session:22222222'] })
    );
    void cortext;
    const res = await board({}, { number: true, session: true });
    const byNumber = Object.fromEntries(
      (res.data?.['cortext-board/Todo'] ?? []).map((r) => [r.number, r.session])
    );
    expect(byNumber).toEqual({ 1: 'ab12cd34', 2: '22222222' });
  });
});
