import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionMailEnabled } from '../../synoptic/src/inbox-push.js';
import { handleHook } from '../src/hook.js';
import { fromRow, renderMailNotice } from '../src/mail-entry.js';

test('session opt-out and explicit target use exact session IDs', () => {
  assert.equal(sessionMailEnabled({}, undefined), true);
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
