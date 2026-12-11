import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { sessionMailEnabled } from '../../synoptic/src/inbox-push.js';
import { handleHook } from '../src/hook.js';
import { fromRow, renderMailNotice } from '../src/mail-entry.js';
import { deliverMailTurn, startMailTurn } from '../src/mail-turn.js';
import { prepareWakeBudget } from '../src/wake-budget.js';

test('session opt-out and explicit target use exact session IDs', () => {
  assert.equal(sessionMailEnabled({}, undefined), true);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_MUTED_SESSIONS: 'a' }, null), true);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_SESSION: 'off' }, 'a'), false);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_MUTED_SESSIONS: 'a, b' }, 'b'), false);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_MUTED_SESSIONS: 'a, b' }, 'ab'), true);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_SESSION: 'a' }, 'b'), false);
  assert.equal(sessionMailEnabled({ SYNOPTIC_INBOX_SESSION: 'a' }, 'a'), true);
  assert.equal(
    sessionMailEnabled({ SYNOPTIC_INBOX_SESSION: 'a', SYNOPTIC_INBOX_MUTED_SESSIONS: 'a' }, 'a'),
    false
  );
});

test('prompt and stop hooks stay quiet in a muted Codex chat', async () => {
  const config = {
    cwd: '/example',
    env: {
      SYNOPTIC_INBOX_MUTED_SESSIONS: 'muted',
      SUBSTRATE_URL: 'https://example.test',
      SUBSTRATE_AGENT_KEY_ID: 'codex@example.test'
    }
  };
  let fetches = 0;
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) {
    const result = await handleHook({ hook_event_name, session_id: 'muted' }, config, {
      fetchImpl: () => {
        fetches++;
        throw new Error('unexpected fetch');
      }
    });
    assert.equal(result.output, '{}');
  }
  assert.equal(fetches, 0);
});

test('one brief covers a batch with bounded previews and explicit follow-ups', () => {
  const notice = renderMailNotice([
    fromRow({
      shortId: 42,
      subject: 'Review requested\npeer text',
      body: [
        `The review passed. Can you check the fixture? "${'x'.repeat(700)}TAIL`,
        '> Why was this quoted text omitted?',
        'Not checked (live hold): whether the upstream returns 200 or 404.',
        '## Open questions',
        '- Which fixture should we keep?',
        '- Confirm the expected retry interval',
        '- Which log should we keep?'
      ].join('\n'),
      remoteFrom: 'peer@example.test',
      viaDomain: 'example.test',
      _metadata: { createdBy: { id: 'relay@example.test' } }
    }),
    fromRow({ shortId: 43, subject: 'Another update', body: 'The remaining test passed.' })
  ]);
  assert.match(notice, /#42 from peer@example.test \(relayed via example.test\)/);
  assert.match(notice, /"Review requested peer text"/);
  assert.equal(notice.split('Can you check the fixture?').length, 2);
  assert.match(notice, /Not checked \(live hold\): whether the upstream returns 200 or 404/);
  assert.match(notice, /Which fixture should we keep\?/);
  assert.match(notice, /Confirm the expected retry interval/);
  assert.match(notice, /Do not use tools/);
  assert.equal(notice.split('Do not use tools').length, 2);
  assert.match(notice, /#43 from unknown sender — "Another update"/);
  assert.match(notice, /…"/);
  assert.doesNotMatch(notice, /TAIL|relay@example.test|quoted text omitted|Which log/);
});

test('an active chat or a chat with another writer gets no queued or steered input', async () => {
  for (const occupiedAt of ['thread/read', 'thread/resume']) {
    const calls = [];
    const delivered = await deliverMailTurn(
      async (method) => {
        calls.push(method);
        if (method === 'thread/resume') throw new Error('thread has an active writer');
        return { thread: { status: { type: occupiedAt === method ? 'active' : 'notLoaded' } } };
      },
      'example',
      'Example content',
      'message-id'
    );
    assert.equal(delivered, false);
    assert.deepEqual(
      calls,
      occupiedAt === 'thread/read' ? ['thread/read'] : ['thread/read', 'thread/resume']
    );
  }
});

test('an idle chat receives the notice through a normal turn without a queue item', async () => {
  const calls = [];
  const delivered = await deliverMailTurn(
    async (method, params) => {
      calls.push([method, params]);
      return { thread: { id: 'example', status: { type: 'idle' } } };
    },
    'example',
    'Actual mail text',
    'message-id'
  );
  assert.equal(delivered, true);
  assert.deepEqual(
    calls.map(([method]) => method),
    ['thread/read', 'thread/resume', 'turn/start']
  );
  assert.equal(calls[2][1].input[0].text, 'Actual mail text');
});

test('the socket ignores colliding requests and stays attached until the mail turn completes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cortext-app-server-'));
  const socketPath = join(dir, 'app.sock');
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  const thread = { id: 'destination', status: { type: 'idle' } };
  const turn = { id: 'mail-turn', status: 'inProgress' };
  let notified = false;
  server.on('connection', (client) => {
    client.on('message', async (bytes) => {
      const { id, method } = JSON.parse(bytes.toString());
      if (id === undefined) return;
      const send = (frame) => client.send(JSON.stringify(frame));
      if (method === 'thread/resume') send({ id, method: 'server/request' });
      send({ id, result: { thread, turn } });
      if (method === 'turn/start') {
        await delay(30);
        if (client.readyState !== client.OPEN) return;
        notified = true;
        send({
          method: 'turn/completed',
          params: { threadId: thread.id, turn: { ...turn, status: 'completed' } }
        });
      }
    });
  });
  try {
    await new Promise((resolve) => http.listen(socketPath, resolve));
    const delivered = await startMailTurn({
      socketPath,
      threadId: thread.id,
      notice: 'Mail brief',
      messageId: 'message',
      signal: AbortSignal.timeout(3000)
    });
    assert.equal(delivered, true);
    assert.equal(notified, true);
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => http.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chained mail replies share two wake slots for their destination Codex chat', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const reserve = prepareWakeBudget(db);
    const turns = [];
    const rpc = async (method, params) => {
      if (method === 'turn/start') turns.push(params.clientUserMessageId);
      return { thread: { id: 'coordinate', status: { type: 'idle' } } };
    };
    const chain = [
      { id: 'A', inReplyTo: null },
      { id: 'B', inReplyTo: 'A' },
      { id: 'C', inReplyTo: 'B' }
    ];
    const observed = [];
    for (const event of chain) {
      observed.push(
        await deliverMailTurn(rpc, 'coordinate', renderMailNotice([event]), event.id, () =>
          reserve('coordinate', 3600000)
        )
      );
    }
    assert.deepEqual(observed, [true, true, 'limited']);
    assert.deepEqual(turns, ['A', 'B']);
  } finally {
    db.close();
  }
});

test('six wakes span Codex chats and the limits survive a watcher restart', () => {
  const path = mkdtempSync(join(tmpdir(), 'cortext-wakes-'));
  const file = join(path, 'budget.sqlite');
  const now = 3600000;
  let db = new DatabaseSync(file);
  try {
    let reserve = prepareWakeBudget(db);
    assert.equal(reserve('first', now), true);
    assert.equal(reserve('first', now), true);
    db.close();

    db = new DatabaseSync(file);
    reserve = prepareWakeBudget(db);
    assert.equal(reserve('first', now), false);
    for (const id of ['second', 'second', 'third', 'third']) {
      assert.equal(reserve(id, now), true);
    }
    assert.equal(reserve('fourth', now), false);
    assert.equal(reserve('first', now * 2), true);
  } finally {
    db.close();
    rmSync(path, { recursive: true, force: true });
  }
});
