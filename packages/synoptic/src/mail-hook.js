// Claude Code's command hooks and Codex share the same UI/context split.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadInbox, resolveIdentityId } from './inbox.js';
import { claimMessage } from './inbox-claim.js';
import { fromRow, readInboxKnobs, stripBodyControls, toWatchMessage } from './inbox-push.js';
import {
  closeHint,
  hasLiveClaim,
  mailMode,
  moreReceipts,
  RECEIPT_LIMIT,
  receipt,
  workReference
} from './mail-reference.js';
import { sessionInstance } from './session.js';
import { substrateMutate, substrateQuery } from './substrate-http.js';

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
      db = new DatabaseSync(join(dir, 'mail-receipts.sqlite'), { timeout: 750 });
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS shown (scope TEXT, id TEXT, PRIMARY KEY(scope,id));
        CREATE TABLE IF NOT EXISTS sessions (scope TEXT PRIMARY KEY, lastSeen INTEGER)`);
      const now = Date.now();
      const cutoff = now - 30 * 86400000;
      db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?)').run(scope, now);
      // Keep active sessions deduplicated, and expire inactive ones after a month.
      db.prepare(
        'DELETE FROM shown WHERE scope IN (SELECT scope FROM sessions WHERE lastSeen < ?)'
      ).run(cutoff);
      db.prepare('DELETE FROM sessions WHERE lastSeen < ?').run(cutoff);
      const add = db.prepare('INSERT OR IGNORE INTO shown VALUES (?,?)');
      const added = rows.filter((m) => add.run(scope, m.id).changes);
      db.exec('COMMIT');
      fresh = added;
    } catch {
      // Display without deduplication.
    } finally {
      db?.close();
    }
  }
  return fresh.length ? { systemMessage: pageOf(fresh) } : {};
}

function pageOf(rows, page = 0) {
  const start = Math.max(0, page - 1) * RECEIPT_LIMIT;
  const end = start + RECEIPT_LIMIT;
  const lines = rows
    .slice()
    .reverse()
    .slice(start, end)
    .map((m) => `${receipt(fromRow(m))} · cortext-mail ${m.shortId}`);
  if (rows.length > end) {
    lines.push(
      page === 0
        ? moreReceipts(rows.length - end)
        : `+${rows.length - end} more · cortext-mail list ${page + 1}`
    );
  }
  return lines.join('\n') || 'No unread mail on this page.';
}

// Reserve exact commands only. A failed command must not fall through to inference.
export function mailCommand(input) {
  if (input?.hook_event_name !== 'UserPromptSubmit' || typeof input.prompt !== 'string')
    return null;
  const match = /^cortext-mail (?:(list)(?: ([1-9]\d*))?|(close )?#?([1-9]\d*))$/.exec(
    input.prompt.trim()
  );
  if (!match) return null;
  return {
    action: match[1] || (match[3] ? 'close' : 'open'),
    number: Number(match[2] ?? match[4] ?? 1)
  };
}

export const unavailable = {
  decision: 'block',
  reason: 'Cortext mail unavailable. Check the inbox and try again.'
};

async function runCommand({ action, number }, options) {
  if (!Number.isSafeInteger(number)) return unavailable;
  try {
    if (action === 'list') {
      const rows = await loadInbox(options);
      if (!rows) return unavailable;
      return { decision: 'block', reason: 'Cortext inbox', systemMessage: pageOf(rows, number) };
    }
    const shortId = number;
    const recipient = await resolveIdentityId(options);
    if (!recipient) return unavailable;
    const { namespace, substrateUrl, fetchImpl } = options;
    const key = `${namespace}/AgentMessage`;
    const data = await substrateQuery(
      substrateUrl,
      {
        [key]: {
          params: { where: { recipient: { eq: recipient }, shortId: { eq: shortId } }, limit: 1 },
          fields: {
            id: true,
            shortId: true,
            tags: true,
            ...(action === 'open' && {
              subject: true,
              body: true,
              remoteFrom: true,
              viaDomain: true,
              _metadata: true
            })
          }
        }
      },
      { fetchImpl }
    );
    const row = data[key]?.[0];
    if (row?.shortId !== shortId) return unavailable;
    if (action === 'close') {
      if (mailMode(row) === 'Work' || !row.id)
        return { decision: 'block', reason: 'Only FYIs and decisions can be closed here.' };
      const ack = `${namespace}/ackAgentMessage`;
      const result = await substrateMutate(
        substrateUrl,
        {
          [ack]: { params: { id: row.id }, fields: { id: true, status: true } }
        },
        { fetchImpl }
      );
      if (result[ack]?.id !== row.id || result[ack]?.status !== 'acked') return unavailable;
      return { decision: 'block', reason: `Closed Cortext #${shortId}.` };
    }
    return {
      decision: 'block',
      reason: `Opened Cortext #${shortId} locally.`,
      systemMessage: `${receipt(fromRow(row), true)}${closeHint(row)}\n${stripBodyControls(row.body ?? '')}`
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
  const options = {
    substrateUrl,
    namespace,
    agentKid,
    fetchImpl,
    allPages: true,
    headersOnly: true
  };
  const command = mailCommand(input);
  if (command) return runCommand(command, options);
  const check = stop ? env.SYNOPTIC_INBOX_STOP_CHECK : env.SYNOPTIC_INBOX_PROMPT_CHECK;
  if (!agentKid || !substrateUrl || check === 'off' || (stop && input.stop_hook_active)) return {};
  const rows = (await loadInbox(options)) ?? [];
  const session = input?.session_id;
  const instance = sessionInstance(session);
  const knobs = readInboxKnobs(env);
  const mail = rows.map((row) => toWatchMessage(row, { kid: agentKid, ...knobs }));
  const now = Date.now();
  // A prompt advertises work without reserving it. Stop can renew our own
  // claim when work is still unread. Held relays reach only these seams.
  const eligible = mail.filter(
    (m) =>
      !m.fromSelf &&
      mailMode(m) === 'Work' &&
      (check !== 'held' || m.held) &&
      (!hasLiveClaim(m, now) || m.claimedBy === instance)
  );
  const work = eligible.slice(0, RECEIPT_LIMIT);
  const refs = await Promise.all(
    work.map(async (m) => {
      const outcome = stop
        ? (await claimMessage({ env, fetchImpl, id: m.id, instance })).outcome
        : hasLiveClaim(m, now)
          ? 'won'
          : 'unclaimed';
      return { ...m, outcome };
    })
  );
  if (signal?.aborted) return {};
  const ref = workReference(
    refs.filter((m) => m.outcome !== 'taken' && m.outcome !== 'done'),
    namespace,
    instance,
    eligible.length - work.length
  );
  const visible = rows.filter(
    (_, i) => mail[i].held || (!env.SYNOPTIC_INBOX_BRIDGE && check !== 'held')
  );
  const out = receipts(visible, env, session);
  if (stop) return ref ? { ...out, decision: 'block', reason: ref } : out;
  const fyis = mail.filter((m) => mailMode(m) === 'FYI').length;
  const decisions = mail.filter((m) => mailMode(m) === 'Decision').length;
  const counts =
    fyis || decisions ? `Cortext display only: ${fyis} FYIs, ${decisions} decisions unread.` : '';
  const additionalContext = [counts, ref].filter(Boolean).join('\n');
  return additionalContext
    ? { ...out, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }
    : out;
}
