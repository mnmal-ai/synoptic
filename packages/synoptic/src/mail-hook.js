// Claude Code's command hooks and Codex share the same UI/context split.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadInbox, resolveIdentityId } from './inbox.js';
import { claimMessage } from './inbox-claim.js';
import { fromRow, readInboxKnobs, stripBodyControls, toWatchMessage } from './inbox-push.js';
import { hasLiveClaim, mailMode, receipt, workReference } from './mail-reference.js';
import { sessionInstance } from './session.js';
import { substrateQuery } from './substrate-http.js';

// Hooks run in fresh processes. Remember only opaque IDs, independently of the
// desktop notifier, mailbox state and claims. A failed cache may repeat a line.
export function receipts(rows, env, session) {
  if (!rows.length) return {};
  let fresh = rows;
  if (session) {
    let db;
    try {
      const state = env.XDG_STATE_HOME;
      const dir = join(
        state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'),
        'synoptic'
      );
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const scope = createHash('sha256')
        .update(
          JSON.stringify([
            env.SUBSTRATE_URL,
            env.SUBSTRATE_NAMESPACE ?? 'cortext',
            env.SUBSTRATE_AGENT_KEY_ID,
            session
          ])
        )
        .digest('hex');
      db = new DatabaseSync(join(dir, 'mail-receipts.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS shown (scope TEXT, id TEXT, PRIMARY KEY(scope,id))');
      const add = db.prepare('INSERT OR IGNORE INTO shown VALUES (?,?)');
      db.exec('BEGIN IMMEDIATE');
      const added = rows.filter((m) => add.run(scope, m.id).changes);
      db.exec('COMMIT');
      fresh = added;
    } catch {
      // Display without deduplication.
    } finally {
      db?.close();
    }
  }
  return fresh.length
    ? {
        systemMessage: fresh
          .map((m) => `${receipt(fromRow(m))} · cortext-mail ${m.shortId}`)
          .join('\n')
      }
    : {};
}

// Only the exact reader command consumes a prompt. Opening is a query, never
// markAgentMessageRead (which would take the message out of the unread queue).
export function openNumber(input) {
  const n =
    input?.hook_event_name === 'UserPromptSubmit' &&
    typeof input.prompt === 'string' &&
    /^cortext-mail #?([1-9]\d*)$/.exec(input.prompt?.trim())?.[1];
  return n && Number.isSafeInteger(Number(n)) ? Number(n) : null;
}

export const unavailable = { decision: 'block', reason: 'Cortext mail unavailable. Try again.' };

async function openOriginal(shortId, options) {
  try {
    const recipient = await resolveIdentityId(options);
    if (!recipient) return unavailable;
    const key = `${options.namespace}/AgentMessage`;
    const data = await substrateQuery(
      options.substrateUrl,
      {
        [key]: {
          params: { where: { recipient: { eq: recipient }, shortId: { eq: shortId } }, limit: 1 },
          fields: {
            shortId: true,
            subject: true,
            body: true,
            tags: true,
            remoteFrom: true,
            viaDomain: true,
            _metadata: true
          }
        }
      },
      { fetchImpl: options.fetchImpl }
    );
    const row = data[key]?.[0];
    if (row?.shortId !== shortId) return unavailable;
    return {
      decision: 'block',
      reason: `Opened Cortext #${shortId} locally.`,
      systemMessage: `${receipt(fromRow(row), true)}\n${stripBodyControls(row.body ?? '')}`
    };
  } catch {
    return unavailable;
  }
}

export async function mailHook({ input, env, fetchImpl, signal = undefined }) {
  const stop = input?.hook_event_name === 'Stop';
  const {
    SUBSTRATE_URL: substrateUrl,
    SUBSTRATE_NAMESPACE: namespace = 'cortext',
    SUBSTRATE_AGENT_KEY_ID: agentKid
  } = env;
  const options = { substrateUrl, namespace, agentKid, fetchImpl };
  const number = openNumber(input);
  if (number) return openOriginal(number, options);
  const check = stop ? env.SYNOPTIC_INBOX_STOP_CHECK : env.SYNOPTIC_INBOX_PROMPT_CHECK;
  if (!agentKid || !substrateUrl || check === 'off' || (stop && input.stop_hook_active)) return {};
  const rows = (await loadInbox({ ...options, allPages: true, headersOnly: true })) ?? [];
  const session = input?.session_id;
  const instance = sessionInstance(session);
  const knobs = readInboxKnobs(env);
  const mail = rows.map((row) => toWatchMessage(row, { kid: agentKid, ...knobs }));
  const now = Date.now();
  // Leave a live claim alone, even our own. It was already handed off.
  const work =
    instance && check !== 'held'
      ? mail
          .filter((m) => !m.held && !m.fromSelf && mailMode(m) === 'Work' && !hasLiveClaim(m, now))
          .slice(0, 5)
      : [];
  const claims = await Promise.all(
    work.map((m) => claimMessage({ env, fetchImpl, id: m.id, instance }))
  );
  if (signal?.aborted) return {};
  const won = work.filter((_, i) => claims[i].outcome === 'won');
  const visible = rows.filter(
    (_, i) => mail[i].held || (!env.SYNOPTIC_INBOX_BRIDGE && check !== 'held')
  );
  const out = receipts(visible, env, session);
  if (!won.length) return out;
  const ref = workReference(
    won.map((m) => m.shortId),
    namespace,
    instance
  );
  return stop
    ? { ...out, decision: 'block', reason: ref }
    : { ...out, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ref } };
}
