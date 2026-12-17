import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliverOnce, desktopNotice, notify, pendingMail } from '../src/inbox-notify.js';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-notify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('read the directed unread inbox across pages, excluding self and held relay mail', async () => {
  const env = { SUBSTRATE_URL: 'http://localhost', SUBSTRATE_AGENT_KEY_ID: 'me' };
  const row = (n, sender) => ({
    id: String(n),
    shortId: n,
    _metadata: { createdBy: { id: sender } },
    subject: 'line\nnext',
    body: 'x'.repeat(700)
  });
  const key = 'cortext/AgentMessage';
  const messages = await pendingMail(env, async (url, opts) => {
    assert.equal(url, 'http://localhost/substrate/v1/query');
    const frame = JSON.parse(opts.body)[key];
    if (!frame) return Response.json({ data: { 'cortext/AgentIdentity': [{ id: 'mine' }] } });
    assert.deepEqual(frame.params.where, {
      recipient: { eq: 'mine' },
      status: { eq: 'unread' },
      archived: { eq: false }
    });
    if (frame.params.cursor === 'more') return Response.json({ data: { [key]: [row(1, 'peer')] } });
    return Response.json({
      data: {
        [key]: [
          row(4, 'me'),
          { ...row(3, 'relay'), remoteFrom: 'peer', viaDomain: 'elsewhere' },
          row(2, 'peer')
        ]
      },
      _pagination: { [key]: { hasMore: true, nextCursor: 'more' } }
    });
  });
  assert.deepEqual(
    messages.map((m) => m.id),
    ['2', '1']
  );
  assert.equal(messages[0].subject, 'line next');
  assert.equal(messages[0].preview.length, 321);
  assert.equal(messages[0].body, undefined);
  await assert.rejects(pendingMail(env, async () => Response.json({ data: {} })));
  await assert.rejects(notify(env, ['/bin/false']), /signing/);
  await assert.rejects(notify(env, ['./relative']), /absolute/);
});

test('a locked chat does not silence the second destination or consume a receipt', async (t) => {
  const dir = workspace(t);
  const primary = join(dir, 'primary.db');
  const backup = join(dir, 'backup.db');
  const messages = [{ id: 'a' }, { id: 'b' }];
  const path = join(dir, 'notifier with spaces');
  writeFileSync(
    path,
    `#!${process.execPath}
import { readFileSync } from 'node:fs';
const { messages } = JSON.parse(readFileSync(0, 'utf8'));
if (process.argv.length !== 2 || process.env.SUBSTRATE_AGENT_KEY_PATH) process.exit(1);
console.log(JSON.stringify({ accepted: messages.map(m => m.id) }));
`,
    { mode: 0o700 }
  );
  const [busy, ok] = await Promise.all([
    deliverOnce(primary, path, messages, () => {
      throw new Error('active writer');
    }),
    deliverOnce(backup, path, messages)
  ]);
  assert.deepEqual(busy, { accepted: 0, deferred: 2 });
  assert.deepEqual(ok, { accepted: 2, deferred: 0 });
  assert.deepEqual(await deliverOnce(backup, path, messages), { accepted: 0, deferred: 0 });
  assert.equal((await deliverOnce(primary, path, messages, () => ['foreign'])).accepted, 0);
  assert.equal((await deliverOnce(primary, path, messages, () => ['a'])).deferred, 1);
  // b was handled elsewhere. A new pass must only send c.
  const retried = await deliverOnce(primary, path, [{ id: 'a' }, { id: 'c' }]);
  assert.deepEqual(retried, { accepted: 1, deferred: 0 });
});

test('overlap cannot double-send and a failed batch rotates behind untried mail', async (t) => {
  const file = join(workspace(t), 'receipts.db');
  const mail = Array.from({ length: 13 }, (_, id) => ({ id: String(id) }));
  const gate = Promise.withResolvers();
  const first = deliverOnce(file, '/x', mail, () => gate.promise);
  await assert.rejects(
    deliverOnce(file, '/x', mail, () => []),
    /locked/
  );
  gate.resolve([]);
  assert.equal((await first).deferred, 13);
  const sent = [];
  await deliverOnce(file, '/x', mail, (_, batch) => {
    sent.push(...batch);
    return [];
  });
  assert.equal(sent[0].id, '12');
});

test('the desktop notice exposes only numbers and needs command success', async () => {
  const messages = [{ id: 'id', shortId: 18, subject: 'secret', from: 'private' }];
  for (const platform of ['darwin', 'linux']) {
    const calls = [];
    const accepted = await desktopNotice(messages, platform, (cmd, args) =>
      calls.push([cmd, args])
    );
    assert.deepEqual(accepted, ['id']);
    assert.match(JSON.stringify(calls), /#18/);
    assert.doesNotMatch(JSON.stringify(calls), /secret|private/);
  }
  await assert.rejects(desktopNotice(messages, 'darwin', () => Promise.reject(new Error('busy'))));
  await assert.rejects(desktopNotice([{ shortId: 'not a number' }]), /Invalid/);
  assert.deepEqual(await notify({ SYNOPTIC_INBOX_PUSH: 'off' }, ['--desktop']), []);
});
