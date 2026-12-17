// Agent mail pushed into a running OMP session. The shared watcher
// (runWatcher, also behind the Claude and OpenCode bridges) emits each new
// unread message; this module hands it to OMP's sendMessage, which steers it
// into a turn in progress, or, with SYNOPTIC_INBOX_WAKE=on, starts a turn in
// an idle session. Without wake an idle session gets the message appended and
// reads it on its next turn. With wake on, mail that was already waiting when
// the session started is delivered too. Own mail and held mail (another server's, not
// allowlisted) are never pushed. Mail a turn is about to read (one in progress,
// or the wake this delivery starts) is claimed for the session first, so of
// several sessions on one key only one is handed it. Allowlisted urgent mail (SYNOPTIC_INBOX_
// URGENT_FROM) preempts a busy turn: the running turn is interrupted and the
// mail queued to resume it (3 per hour, 20 s grace for a tool in flight).
// Nothing here throws into OMP.

import { claimMessage } from '../../synoptic/src/inbox-claim.js';
import {
  createBudget,
  readInboxKnobs,
  renderPushRow,
  urgentNotice
} from '../../synoptic/src/inbox-push.js';
import { runWatcher as sharedWatcher } from '../../synoptic/src/inbox-watch.js';

export const INBOX_CUSTOM_TYPE = 'cortext-inbox';

/** One message as runWatcher emits it (synoptic toWatchMessage). */
type WatchMessage = {
  type: 'message';
  id: string;
  shortId: number;
  inReplyTo: string | null;
  fromSelf: boolean;
  held: boolean;
  urgent: boolean;
  createdAt: string;
  [k: string]: unknown;
};
type WatchEvent = WatchMessage | { type: 'status' | 'handled'; [k: string]: unknown };

export type SendMessage = (
  message: { customType: string; content: string; display: boolean },
  options?: { triggerTurn?: boolean }
) => void;

/** Interrupts the running turn. OMP's ctx.abort() maps to
 *  session.abort({ reason: USER_INTERRUPT_LABEL }); fire-and-forget. */
export type Interrupt = () => void;

/** The host-facing handle returned by startInboxPush. The host reports turn
 *  and tool boundaries and hands over the interrupt it captured from a
 *  handler's context; `stop` tears the watcher down. */
export type InboxPush = {
  /** The host reports a turn starting. */
  turnStarted(): void;
  /** The host reports a tool starting. */
  toolStarted(): void;
  /** The host reports a tool finishing. */
  toolFinished(): void;
  /** The host reports a turn ending. */
  turnEnded(): void;
  /** The host hands the interrupt it captured from a handler's context. */
  setInterrupt(fn: Interrupt | null): void;
  /** The current model's context window in tokens, or undefined when the host does not say. */
  setContextWindow(tokens: number | undefined): void;
  /** Tears the watcher down. */
  stop(): void;
};

type Deps = {
  runWatcher: typeof sharedWatcher;
  now: () => number;
  after: (ms: number, fn: () => void) => () => void;
  claim?: typeof claimMessage;
};

const DELIVERED_CAP = 500;
const RESPAWN_MS = 5_000;
const RESPAWN_MAX_MS = 300_000;
/** Grace for a tool in flight before an urgent preemption cuts it (OpenCode parity). */
const GRACE_MS = 20_000;

function abortableSleep(signal: AbortSignal) {
  return (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
}

/** urgentNotice's head, with OMP's account of an interrupt. The shared wording
 *  describes Claude Code moving a running command to the background. */
function ompUrgentNotice(m: WatchMessage, interrupted: boolean): string {
  const head = urgentNotice(m, { interrupted: false });
  if (!interrupted) return head;
  return (
    `${head} Your previous turn was interrupted to deliver it, and a tool call that was running ` +
    'may have been cut off before it finished. Check the state of anything you were changing before you continue.'
  );
}

/** Starts the watcher unless push is off or there is no identity. Returns the stop function. */
export function startInboxPush(
  send: SendMessage,
  access: {
    env: NodeJS.ProcessEnv;
    fetchImpl: typeof fetch;
    instance?: string | null;
    /** Also deliver mail that was already unread when the watcher starts. Needs wake on. */
    queued?: boolean;
  },
  deps: Deps = { runWatcher: sharedWatcher, now: Date.now, after: defaultAfter }
): InboxPush {
  const { env } = access;
  const knobs = readInboxKnobs(env);
  if (!knobs.push || !env.SUBSTRATE_URL || !env.SUBSTRATE_AGENT_KEY_ID) {
    return {
      turnStarted() {},
      toolStarted() {},
      toolFinished() {},
      turnEnded() {},
      setInterrupt() {},
      setContextWindow() {},
      stop() {}
    };
  }
  const ns = env.SUBSTRATE_NAMESPACE ?? 'cortext';
  const instance = access.instance ?? null;
  const claim = deps.claim ?? claimMessage;
  // Same caps as the OpenCode bridge: a chatty peer cannot drive turns unattended.
  const wakes = createBudget({ perHour: 6, perThread: 2 });
  const preemptions = createBudget({ perHour: 3 });
  const delivered = new Set<string>();
  const ctl = new AbortController();
  const { signal } = ctl;
  const sleep = abortableSleep(signal);
  const fetchImpl = ((url: string, init: RequestInit = {}) =>
    access.fetchImpl(url, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal
    })) as typeof fetch;

  // Urgent preemption state. `busy` is set by the host while a turn runs and
  // cleared when it ends; `toolsInFlight` counts tools the host reports running.
  let busy = false;
  let toolsInFlight = 0;
  let interrupt: Interrupt | null = null;
  let contextWindow: number | undefined;
  let disposed = false;
  // The message whose wake has been budgeted and whose turn has not started yet.
  let waking: string | null = null;
  // Ids that already preempted, so a reconnect snapshot re-sending a row acts once.
  const acted = new Set<string>();
  type Pending = { m: WatchMessage; cancel: () => void };
  const pending = new Map<string, Pending>();

  const row = (m: WatchMessage) =>
    renderPushRow(m, ns, { instance, nowMs: deps.now(), contextWindow });

  /** Interrupt the running turn, then queue the mail to resume it. */
  const preempt = (m: WatchMessage): void => {
    pending.delete(m.id);
    if (disposed) return;
    let interrupted = false;
    if (busy && interrupt !== null) {
      try {
        interrupt();
        interrupted = true;
      } catch {
        // The turn ended first; the queued notice starts the next one.
      }
    }
    const notice = ompUrgentNotice(m, interrupted);
    const text = delivered.has(m.id) ? notice : `${row(m)}\n\n${notice}`;
    try {
      send({ customType: INBOX_CUSTOM_TYPE, content: text, display: true }, { triggerTurn: true });
      delivered.add(m.id);
      if (delivered.size > DELIVERED_CAP)
        delivered.delete(delivered.values().next().value as string);
    } catch {
      // OMP refused the send; the prompt hook and the stop check still surface the mail.
    }
  };

  const firePending = (): void => {
    for (const p of [...pending.values()]) {
      p.cancel();
      preempt(p.m);
    }
  };

  const onEvent = (ev: WatchEvent): void => {
    if (signal.aborted || disposed || ev.type !== 'message') return;
    const m = ev as WatchMessage;
    // A held message (another server's, not allowlisted) is left for the prompt and stop checks.
    if (m.fromSelf || m.held || delivered.has(m.id)) return;
    const markDelivered = () => {
      delivered.add(m.id);
      if (delivered.size > DELIVERED_CAP)
        delivered.delete(delivered.values().next().value as string);
    };

    // Urgent mail from an allowlisted sender preempts the busy turn.
    if (m.urgent && knobs.urgentFrom.length > 0 && !acted.has(m.id)) {
      acted.add(m.id);
      if (busy && preemptions.take(m, deps.now())) {
        if (toolsInFlight > 0) {
          // Wait for the running tool, cutting it only if the grace period expires.
          const cancel = deps.after(GRACE_MS, () => {
            if (pending.has(m.id)) preempt(m);
          });
          pending.set(m.id, { m, cancel });
          return;
        }
        preempt(m);
        return;
      }
      // Idle, or the preemption budget is spent: fall through to normal delivery.
    }

    // The budget caps wakes, not messages: mail read by a running turn, or riding a wake already
    // on its way, spends nothing.
    let paid = false;
    const mayTurn = (): boolean => {
      if (!knobs.wake) return false;
      if (busy || paid || waking !== null) return true;
      paid = wakes.take(m, deps.now());
      if (paid) waking = m.id;
      return paid;
    };
    const notSent = () => {
      if (waking === m.id) waking = null;
    };
    const deliver = (shown: WatchMessage): void => {
      // Asked again here: the turn this mail was to ride can end while the claim is in flight.
      const triggerTurn = mayTurn();
      try {
        send(
          { customType: INBOX_CUSTOM_TYPE, content: row(shown), display: true },
          { triggerTurn }
        );
        markDelivered();
      } catch {
        // OMP refused the send; the prompt hook and the stop check still surface the mail.
        delivered.delete(m.id);
        notSent();
      }
    };
    // An idle session that will not wake claims nothing, so it cannot hold mail it is not working on.
    if (instance === null || !(busy || mayTurn())) {
      deliver(m);
      return;
    }
    markDelivered(); // before the wait, so a row the watcher re-sends is not delivered twice
    void claim({ env, fetchImpl, id: m.id, instance }).then(({ outcome }) => {
      if (signal.aborted || disposed) return;
      // Another session has it, or it is closed: not shown here.
      if (outcome === 'taken' || outcome === 'done') return notSent();
      deliver(
        outcome === 'won'
          ? { ...m, claimedBy: instance, claimedAt: new Date(deps.now()).toISOString() }
          : m
      );
    });
  };

  // Fixed once, so a respawned watcher still delivers mail that arrived while it was down.
  const since = new Date(access.queued && knobs.wake ? 0 : deps.now()).toISOString();
  let crashes = 0;
  const run = (): void => {
    let wentLive = false;
    Promise.resolve()
      .then(() =>
        deps.runWatcher({
          env,
          fetchImpl,
          since,
          namespace: ns,
          signal,
          sleep,
          emit: (ev: WatchEvent) => {
            if (ev.type === 'status' && ev.state === 'live') wentLive = true;
            onEvent(ev);
          }
        })
      )
      .then(
        () => {
          // Returned on its own after reporting `disabled`: nothing to restart.
        },
        () => {
          if (signal.aborted) return;
          crashes = wentLive ? 1 : crashes + 1;
          sleep(Math.min(RESPAWN_MAX_MS, RESPAWN_MS * 2 ** (crashes - 1))).then(run, () => {});
        }
      );
  };
  run();

  return {
    /** The host reports a turn starting. */
    turnStarted() {
      busy = true;
      waking = null;
      toolsInFlight = 0;
    },
    /** The host reports a tool starting. */
    toolStarted() {
      toolsInFlight += 1;
    },
    /** The host reports a tool finishing. */
    toolFinished() {
      toolsInFlight = Math.max(0, toolsInFlight - 1);
      if (toolsInFlight === 0) firePending();
    },
    /** The host reports a turn ending. */
    turnEnded() {
      busy = false;
      toolsInFlight = 0;
      firePending();
    },
    /** The host hands the interrupt it captured from a handler's context. */
    setInterrupt(fn: Interrupt | null) {
      interrupt = fn;
    },
    setContextWindow(tokens: number | undefined) {
      contextWindow = tokens;
    },
    stop() {
      disposed = true;
      for (const p of pending.values()) p.cancel();
      pending.clear();
      ctl.abort();
    }
  };
}

function defaultAfter(ms: number, fn: () => void): () => void {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}
