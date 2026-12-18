import type { EngineInterface, Register } from 'claude-code';
import { update } from 'claude-code';
import {
  createBudget,
  laterCursor,
  lineSplitter,
  urgentNotice
} from '../../synoptic/src/inbox-push.js';
import {
  hasLiveClaim,
  mailMode,
  moreReceipts,
  RECEIPT_LIMIT,
  workReference
} from '../../synoptic/src/mail-reference.js';
import { sessionInstance } from '../../synoptic/src/session.js';
import type { InboxMessage, WatchEvent } from '../types';
import { type Receipts, registerMailCard, restoreReceipts, showReceipt } from './mail-card.js';
import { mailCallLine, mailPeerLabel, parseMailSend } from './mail-text.js';
import {
  newSharePane,
  registerShare,
  type SharePane,
  shareMail,
  shareReply,
  shareToolCall,
  startShare
} from './session-share.js';
import { newTodosPane, registerTodos, startTodos } from './todos-pane.js';

const DELIVERED = { plugin: 'cortext', key: 'inboxDelivered' } as const;
const CURSOR = { plugin: 'cortext', key: 'inboxCursor' } as const;
const WAKE = 'New agent mail is above. Read it before continuing.';
const GRACE_MS = 20_000;
const RESPAWN_MS = 5_000;
const RESPAWN_MAX_MS = 300_000;
const SKEW_MS = 60_000;

// What the hooks share. Module variables reset on every reload; what must survive one lives in $.state.
type Bridge = {
  ns: string; // SUBSTRATE_NAMESPACE, so a pushed row names the mutations that close it
  turnId: string | undefined;
  interactive: boolean;
  instance: string | null; // this session's stamp, so its own claim is not shown as another's
  cwd: string | undefined; // where the session runs, for the claim helper
  waking: boolean;
  wakeOn: boolean; // from the watcher's `live` line (D1: off by default)
  toolsInFlight: number;
  failedSpawns: number; // consecutive watcher exits with no `live`, for the respawn backoff
  receipts: Receipts;
  late: InboxMessage[]; // appended since the latest main-thread step began
  wakes: ReturnType<typeof createBudget>;
  preemptions: ReturnType<typeof createBudget>;
  share: SharePane; // read-only session sharing: what this session publishes when it is on
};

// Top-level declarations, not closures in register: `claude plugin validate` follows $ only
// into a function declared at the top of the file.
function wake(b: Bridge, $: EngineInterface): void {
  if (b.waking) return;
  b.waking = true;
  // Never awaited: submit resolves when the next turn starts, which needs this one to end.
  // A refused or dropped submit (the session ending, the module unloading) has nothing to retry,
  // and must not surface as an unhandled rejection.
  $.prompt
    .submit({ text: WAKE })
    .catch(() => {})
    .finally(() => {
      b.waking = false;
    });
}

async function preempt(b: Bridge, $: EngineInterface, m: InboxMessage): Promise<void> {
  let interrupted = false;
  if (b.turnId !== undefined) {
    try {
      await $.turn.abort({ turnId: b.turnId });
      interrupted = true;
    } catch {
      // The turn ended first. The notice below starts the next one.
    }
  }
  $.prompt.submit({ text: urgentNotice(m, { interrupted }) }).catch(() => {}); // as in wake()
}

type Claim = { outcome: 'won' | 'taken' | 'done' | 'unknown' };

/**
 * Take a message for this session before it is handed over to act on. The module has no signing
 * key, so a helper process makes the call. An unknown outcome keeps the reference visible without asserting ownership.
 */
async function claim(b: Bridge, $: EngineInterface, m: InboxMessage): Promise<Claim> {
  if (b.instance === null || b.cwd === undefined) return { outcome: 'unknown' };
  try {
    const split = lineSplitter();
    let answer: Partial<Claim> | undefined;
    const helper = $.process.spawn({
      argv: ['node', `${$.plugin.root}/hooks/inbox-claim.mjs`, m.id, b.instance],
      cwd: b.cwd
    });
    for await (const piece of helper)
      if (piece.stream === 'stdout')
        for (const line of split(piece.text) as Partial<Claim>[]) answer = line;
    const outcome = answer?.outcome;
    return outcome === 'won' || outcome === 'taken' || outcome === 'done'
      ? { outcome }
      : { outcome: 'unknown' };
  } catch {
    return { outcome: 'unknown' };
  }
}

async function deliver(
  b: Bridge,
  $: EngineInterface,
  m: InboxMessage,
  queued: boolean,
  show = true
): Promise<void> {
  // Held mail (another server's, not allowlisted) stays unread for the prompt and Stop summaries:
  // not appended, no wake, and the cursor stays put.
  if (m.held) return;
  const { value: ids = [] } = await $.state.get(DELIVERED);
  if (ids.includes(m.id)) {
    if (show && !b.receipts.has(`mail-${m.shortId}`)) await showReceipt(b.receipts, $, m);
    return;
  }
  if (show) await showReceipt(b.receipts, $, m);
  if (!m.fromSelf) await shareMail(b.share, $, 'in', mailPeerLabel(m.from, m.external));
  await update($, DELIVERED, (prev) => [...(prev ?? []), m.id].slice(-500));
  await update($, CURSOR, (prev) => laterCursor(prev, m.createdAt));
  if (m.fromSelf || mailMode(m) !== 'Work' || (queued && !(b.interactive && b.wakeOn))) return;

  // Only a running turn or a budgeted wake takes work. The next prompt or
  // Stop can still claim it if this session is idle.
  b.instance = sessionInstance(await $.session.id());
  if (!b.instance) return;
  const now = await $.clock.now();
  if (hasLiveClaim(m, now)) return;
  let wakeNow = false;
  if (b.turnId === undefined) {
    if (!b.interactive) return;
    if (!m.urgent && !b.waking) {
      if (!b.wakeOn || !b.wakes.take(m, now)) return;
      wakeNow = true;
    }
  }
  const { outcome } = await claim(b, $, m);
  if (outcome === 'taken' || outcome === 'done') return;
  await $.session.append({
    message: {
      type: 'user',
      content: [{ type: 'text', text: workReference([{ ...m, outcome }], b.ns, b.instance) }]
    }
  });
  if (!b.interactive) return;
  if (m.urgent && b.preemptions.take(m, now)) {
    if (b.turnId === undefined || b.toolsInFlight === 0) return preempt(b, $, m);
    // A tool call is in flight: give it the grace period, unless the row lands or the mail is handled first.
    b.late.push(m);
    const pending = b.turnId;
    $.clock.after(GRACE_MS, () => {
      if (b.turnId === pending && b.late.some((x) => x.id === m.id)) void preempt(b, $, m);
    });
    return;
  }
  if (b.turnId !== undefined) b.late.push(m);
  // D1 budgets wakes, not messages: mail that rides a wake already pending spends nothing.
  // A non-urgent wake was budgeted above, before the claim.
  else if (wakeNow || (m.urgent && b.wakeOn && !b.waking && b.wakes.take(m, now))) wake(b, $);
}

export const register: Register = (on) => {
  const todos = newTodosPane();
  registerTodos(on, todos);
  const receipts: Receipts = new Map();
  registerMailCard(on, receipts);
  const share = newSharePane();
  registerShare(on, share);
  const b: Bridge = {
    ns: 'cortext',
    turnId: undefined,
    interactive: false,
    instance: null,
    cwd: undefined,
    waking: false,
    wakeOn: false,
    toolsInFlight: 0,
    failedSpawns: 0,
    receipts,
    late: [],
    wakes: createBudget({ perHour: 6, perThread: 2 }), // D1
    preemptions: createBudget({ perHour: 3 }), // D4
    share
  };

  on('session.start', async ($, e, next) => {
    const started = await next(e);
    // The Todos pane is extra: a refused command registration must not stop mail delivery.
    await startTodos(todos, $, e.cwd).catch((err) =>
      $.ui.log(`cortext: the Todos pane did not start: ${(err as Error).message}`, { to: 'debug' })
    );
    await startShare(share, $, e.cwd).catch((err) =>
      $.ui.log(`cortext: session sharing did not start: ${(err as Error).message}`, {
        to: 'debug'
      })
    );
    b.interactive = e.isInteractive;
    b.instance = sessionInstance(await $.session.id());
    b.cwd = e.cwd;
    b.ns = (await $.env.get('SUBSTRATE_NAMESPACE')) || 'cortext';
    await restoreReceipts(b.receipts, $).catch(() => {});
    const bootAt = await $.clock.now();
    await $.env.set('SYNOPTIC_INBOX_BRIDGE', undefined);

    const run = async (): Promise<void> => {
      const { value: cursor } = await $.state.get(CURSOR);
      // With no cursor the whole unread inbox is read: mail that was waiting when the session
      // started gets a receipt too.
      const since = cursor ?? new Date(0).toISOString();
      const isQueued = (m: InboxMessage) =>
        cursor === undefined && Date.parse(m.createdAt) < bootAt - SKEW_MS;
      const split = lineSplitter();
      let disabled = false;
      let wentLive = false;
      try {
        const watcher = $.process.spawn({
          argv: ['node', `${$.plugin.root}/hooks/inbox-watch.mjs`, '--since', since],
          cwd: e.cwd
        });
        for await (const piece of watcher) {
          if (piece.stream === 'stderr') {
            $.ui.log(piece.text, { to: 'debug' });
            continue;
          }
          for (const ev of split(piece.text) as WatchEvent[]) {
            if (ev.type === 'snapshot') {
              const { value: ids = [] } = await $.state.get(DELIVERED);
              const fresh = ev.messages.filter((m) => !m.held && !ids.includes(m.id));
              const hidden = fresh.length - RECEIPT_LIMIT;
              for (const [i, m] of fresh.entries())
                await deliver(b, $, m, isQueued(m), i >= hidden);
              if (hidden > 0) $.ui.log(moreReceipts(hidden));
            } else if (ev.type === 'message') {
              await deliver(b, $, ev, isQueued(ev));
            } else if (ev.type === 'handled') b.late = b.late.filter((x) => x.id !== ev.id);
            else if (ev.type !== 'status')
              continue; // an unknown line changes nothing
            else if (ev.state === 'disabled') {
              // No identity, PUSH off, bad credential, a crash: stay off, no respawn. It can follow
              // `live`, so the prompt seam is restored below before the run ends.
              disabled = true;
              break;
            } else {
              if (ev.state === 'live') {
                wentLive = true;
                b.failedSpawns = 0;
              }
              if (ev.config !== undefined) b.wakeOn = ev.config.wake;
              // Keep the next prompt available for idle work, without a second receipt.
              await $.env.set('SYNOPTIC_INBOX_BRIDGE', ev.state === 'live' ? 'live' : undefined);
            }
          }
          if (disabled) break;
        }
      } catch (err) {
        $.ui.log(`inbox watcher: ${String(err)}`, { to: 'debug' });
      }
      await $.env.set('SYNOPTIC_INBOX_BRIDGE', undefined);
      if (disabled) return;
      // A watcher that exits without ever going live (a spawn failure, a crash at boot) backs
      // off 5 s × 2^n up to 5 min; one that went live respawns in 5 s.
      const delay = Math.min(RESPAWN_MAX_MS, RESPAWN_MS * 2 ** b.failedSpawns);
      if (!wentLive) b.failedSpawns++;
      $.clock.after(delay, () => void run()); // unload drops the timer
    };
    void run().catch((err) => $.ui.log(`inbox watcher: ${String(err)}`, { to: 'debug' })); // outlives this dispatch
    return started;
  });

  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e); // a subagent's tools run inside the main thread's Agent call
    await shareToolCall(share, $, e.tool, e as unknown as Record<string, unknown>);
    b.toolsInFlight++;
    try {
      const mailLine = mailCallLine(
        e.tool,
        e as unknown as Record<string, unknown>,
        await $.clock.now()
      );
      const ran = await next(e);
      // Only a call that went through: a refused or failed send sent nothing.
      if (mailLine && !ran.deny && !(ran as { isError?: boolean }).isError) {
        $.ui.log(mailLine);
        const sent = parseMailSend(e.tool, e);
        if (sent) await shareMail(share, $, 'out', sent.to);
      }
      return ran;
    } finally {
      b.toolsInFlight--;
    }
  });

  on('turn.start', (_$, e, next) => {
    b.turnId = e.turnId; // main thread only: a subagent's run raises no turn.start
    return next(e);
  });

  on('turn.step', async function* (_$, e, next) {
    if (e.agentId === undefined) b.late = []; // rows appended so far ride this request (approximate, spec §5)
    return yield* next(e);
  });

  on('turn.complete', async ($, e, next) => {
    // A subagent's run raises turn.complete too (TurnCompleteFields.agentId), mid main turn:
    // it must not clear the main turn's id or settle the main turn's late rows.
    if (e.agentId !== undefined) return next(e);
    const done = await next(e);
    b.turnId = undefined;
    await shareReply(share, $, e.answer);
    const now = await $.clock.now();
    // Urgent rows that landed late are owed a turn whatever the wake budget says. Such a row
    // forces a wake past both budgets (D1's wakes and D4's preemptions, which it may have
    // missed); accepted, because only senders on the SYNOPTIC_INBOX_URGENT_FROM allowlist can
    // mark mail urgent (D4).
    if (
      b.interactive &&
      // A pending wake absorbs an urgent late row's notice too: its turn reads the appended row.
      !b.waking &&
      e.reason === 'answer' &&
      b.late.some((m) => m.urgent || (b.wakeOn && b.wakes.take(m, now)))
    ) {
      wake(b, $);
    }
    b.late = [];
    return done;
  });
};
