import assert from 'node:assert/strict';
import test from 'node:test';
import { createBudget, sessionMailEnabled } from '../../synoptic/src/inbox-push.js';
import { handleHook } from '../src/hook.js';
import { fromRow, renderMailNotice } from '../src/mail-entry.js';
import { deliverMailTurn } from '../src/mail-turn.js';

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

test('visible notice contains a bounded, quoted message excerpt and identifies relayed mail', () => {
  const notice = renderMailNotice(
    fromRow({
      shortId: 42,
      subject: 'Review requested\npeer text',
      body: `Can you check the open question? "${'x'.repeat(700)}TAIL`,
      remoteFrom: 'peer@example.test',
      viaDomain: 'example.test',
      _metadata: { createdBy: { id: 'relay@example.test' } }
    })
  );
  assert.match(notice, /#42 from peer@example.test \(relayed via example.test\)/);
  assert.match(notice, /"Review requested peer text"/);
  assert.match(notice, /Can you check the open question\?/);
  assert.match(notice, /…"/);
  assert.doesNotMatch(notice, /TAIL|relay@example.test/);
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

test('wake limits survive a restart and an idle check does not spend them', () => {
  const now = 3600000;
  const budget = createBudget({
    perHour: 6,
    perThread: 2,
    history: [
      { at: now - 10, thread: 'root' },
      { at: now - 20, thread: 'root' }
    ]
  });
  assert.equal(budget.available({ id: 'reply', inReplyTo: 'root' }, now), false);
  const next = { id: 'new' };
  for (let i = 0; i < 4; i++) assert.equal(budget.available(next, now), true);
  assert.equal(budget.take(next, now), true);
  assert.equal(budget.take(next, now), true);
  assert.equal(budget.available(next, now), false);
  assert.equal(budget.available(next, now * 2), true);
});
