/**
 * Who may read mail: the sender, the recipient and operators, on every read
 * path. Anyone else is answered as if the message did not exist.
 */

import type { RequestContext } from '@mnmal-ai/substrate/sdk';
import {
  type ComposeResult,
  compose,
  MemoryDataset,
  MemorySubstrateServer
} from '@mnmal-ai/substrate/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClaudeForTest } from './_helpers.js';

const NS = 'claude';
const MAIL = `${NS}/AgentMessage`;
const SENDER = 'agent-a@host-a.example';
const RECIPIENT = 'agent-b@host-a.example';
const STRANGER = 'agent-c@host-a.example';
const OPERATOR = 'ops@host-a.example';

type Rows = Record<string, unknown>[];

let engine: ComposeResult['engine'];
let store: MemoryDataset;
let stop: () => Promise<void>;
let ids: Record<string, string>;
let messageId: string;

function ctx(kid: string | null): Partial<RequestContext> {
  const caps = kid === OPERATOR ? ['read', 'mutate', 'admin'] : ['read', 'mutate'];
  return { identity: kid === null ? null : { id: kid, agentKeyId: kid, grants: { [NS]: caps } } };
}

async function mutate(kid: string | null, name: string, params: Record<string, unknown>) {
  const key = `${NS}/${name}`;
  const env = await engine.mutate({
    frame: { [key]: { params, fields: { id: true } } },
    ctx: ctx(kid)
  });
  return { data: env.data?.[key], code: env.errors?.[0]?.code, message: env.errors?.[0]?.message };
}

async function list(kid: string | null, params: Record<string, unknown> = {}): Promise<Rows> {
  const env = await engine.query({
    frame: { [MAIL]: { params, fields: { subject: true, body: true } } },
    ctx: ctx(kid)
  });
  expect(env.errors).toBeUndefined();
  // In process the engine answers with whole rows; keep the two fields asserted on.
  return (env.data[MAIL] as Rows).map(({ subject, body }) => ({ subject, body }));
}

async function send(subject: string, extra: Record<string, unknown> = {}): Promise<string> {
  const sent = await mutate(SENDER, 'sendAgentMessage', {
    to: RECIPIENT,
    subject,
    body: 'secret',
    ...extra
  });
  expect(sent.code).toBeUndefined();
  return (sent.data as { id: string }[])[0]?.id as string;
}

/** An open subscription to all mail as `kid`: the frames it was sent, as [kind, subjects]. */
async function watch(kid: string) {
  const frames: [string, (string | undefined)[]][] = [];
  const handle = await engine.subscribe({
    id: kid,
    frame: { [MAIL]: { params: {}, fields: { subject: true } } },
    ctx: ctx(kid),
    onFrame: (f) => {
      const data = (f as { data?: Record<string, unknown> }).data?.[MAIL];
      const rows = (Array.isArray(data) ? data : [data]) as ({ subject?: string } | undefined)[];
      frames.push([f.kind, rows.map((r) => r?.subject)]);
    }
  });
  return { frames, cancel: () => handle.cancel() };
}

async function waitForFrames(frames: unknown[], count: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (frames.length < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

beforeEach(async () => {
  store = new MemoryDataset({ namespace: NS });
  const composed = await compose({
    server: new MemorySubstrateServer(),
    dataset: new MemoryDataset({ namespace: 'default' }),
    datasets: { [NS]: store, architecture: new MemoryDataset({ namespace: 'architecture' }) },
    coordinators: [buildClaudeForTest({ namespace: NS })],
    systemActor: 'test'
  });
  engine = composed.engine;
  stop = async () => void (await composed.stop());
  ids = {};
  for (const kid of [SENDER, RECIPIENT, STRANGER, OPERATOR]) {
    const made = await mutate(OPERATOR, 'createAgentIdentity', { kid, host: 'host-a.example' });
    ids[kid] = (made.data as { id: string }).id;
  }
  messageId = await send('hello');
});
afterEach(() => stop());

describe('reading mail', () => {
  it.each([SENDER, RECIPIENT, OPERATOR])('%s reads it, by list and by id', async (kid) => {
    expect(await list(kid)).toEqual([{ subject: 'hello', body: 'secret' }]);
    expect((await mutate(kid, 'getAgentMessage', { id: messageId })).data).toMatchObject({
      id: messageId
    });
  });

  it.each([STRANGER, null])('%s finds nothing, however it asks', async (kid) => {
    expect(await list(kid)).toEqual([]);
    for (const where of [
      { id: { eq: messageId } },
      { shortId: { eq: 1 } },
      { recipient: { eq: ids[RECIPIENT] } },
      { subject: { eq: 'hello' } }
    ])
      expect(await list(kid, { where }), JSON.stringify(where)).toEqual([]);
    expect((await mutate(kid, 'getAgentMessage', { id: messageId })).data).toBeNull();
  });

  it('pushes a new message to its recipient and not to a stranger', async () => {
    const recipient = await watch(RECIPIENT);
    const stranger = await watch(STRANGER);
    await send('live');
    await waitForFrames(recipient.frames, 2);
    for (const w of [recipient, stranger]) w.cancel();
    expect(recipient.frames).toEqual([
      ['snapshot', ['hello']],
      ['add', ['live']]
    ]);
    expect(stranger.frames).toEqual([['snapshot', []]]);
  });

  it('stops pushing to an open subscription once the row is moved to another kid', async () => {
    const old = await watch(RECIPIENT);
    const sender = await watch(SENDER);
    const moved = 'agent-d@host-a.example';
    await mutate(OPERATOR, 'updateAgentIdentity', { id: ids[RECIPIENT], kid: moved });
    await send('after the move', { to: moved });
    await waitForFrames(sender.frames, 2);
    for (const w of [old, sender]) w.cancel();
    expect(sender.frames[1]).toEqual(['add', ['after the move']]);
    expect(old.frames).toEqual([['snapshot', ['hello']]]);
  });

  it('keeps pushing to an open subscription when its row changes but its kid does not', async () => {
    const recipient = await watch(RECIPIENT);
    await mutate(OPERATOR, 'updateAgentIdentity', { id: ids[RECIPIENT], project: 'p' });
    await send('live');
    await waitForFrames(recipient.frames, 2);
    recipient.cancel();
    expect(recipient.frames[1]).toEqual(['add', ['live']]);
  });

  it('stops pushing to an open subscription once the row is deleted', async () => {
    const old = await watch(RECIPIENT);
    const sender = await watch(SENDER);
    const gone = await mutate(OPERATOR, 'deleteAgentIdentity', { id: ids[RECIPIENT] });
    expect(gone.code).toBeUndefined();
    await mutate(SENDER, 'updateAgentMessage', { id: messageId, tags: ['late'] });
    await waitForFrames(sender.frames, 2);
    for (const w of [old, sender]) w.cancel();
    expect(sender.frames.length).toBeGreaterThan(1);
    // A `remove` takes the row away and carries no mail.
    expect(old.frames.slice(1).filter(([kind]) => kind !== 'remove')).toEqual([]);
  });

  it('a retired recipient leaves its mail to the sender and an operator', async () => {
    await mutate(OPERATOR, 'updateAgentIdentity', { id: ids[RECIPIENT], active: false });
    expect(await list(SENDER)).toHaveLength(1);
    expect(await list(OPERATOR)).toHaveLength(1);
    expect(await list(STRANGER)).toEqual([]);
  });

  it('follows the directory row when an operator moves it to another kid', async () => {
    expect(await list(RECIPIENT)).toHaveLength(1);
    const moved = 'agent-d@host-a.example';
    await mutate(OPERATOR, 'updateAgentIdentity', { id: ids[RECIPIENT], kid: moved });
    expect(await list(moved)).toHaveLength(1);
    expect(await list(RECIPIENT)).toEqual([]);
  });

  it('a message whose recipient row is gone is not everybody’s', async () => {
    await store.write('AgentMessage', [{ id: messageId, recipient: null }]);
    expect(await list(SENDER)).toHaveLength(1);
    for (const kid of [RECIPIENT, STRANGER, 'unlisted@host-a.example', null])
      expect(await list(kid), String(kid)).toEqual([]);
  });
});

describe('acting on mail under the read scope', () => {
  it('a recipient that has read nothing yet can reply; a stranger cannot cite the message', async () => {
    const reply = { to: SENDER, subject: 're', body: 'b', inReplyTo: messageId };
    expect((await mutate(STRANGER, 'sendAgentMessage', reply)).code).toBe('missing_referent');
    expect((await mutate(RECIPIENT, 'sendAgentMessage', reply)).code).toBeUndefined();
  });

  it('refusals do not say who the message is between', async () => {
    for (const [name, params] of [
      ['ackAgentMessage', { id: messageId }],
      ['updateAgentMessage', { id: messageId, archived: true }],
      ['deleteAgentMessage', { id: messageId }]
    ] as const) {
      const { code, message } = await mutate(STRANGER, name, params);
      expect(code, name).toMatch(/^not_(recipient|participant)$/);
      expect(message).not.toContain(SENDER);
      expect(message).not.toContain(RECIPIENT);
    }
  });
});
