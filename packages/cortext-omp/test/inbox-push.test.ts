import { describe, expect, it } from 'vitest';
import { INBOX_CUSTOM_TYPE, type SendMessage, startInboxPush } from '../src/inbox-push.js';

const ENV = { SUBSTRATE_URL: 'https://substrate.example', SUBSTRATE_AGENT_KEY_ID: 'me@host' };

const START = Date.parse('2026-11-18T00:00:00Z');

function msg(id: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'message' as const,
    id,
    shortId: 7,
    subject: 'hello',
    body: 'body',
    inReplyTo: null,
    tags: null,
    from: 'peer@host',
    instance: null,
    createdAt: '2026-11-18T00:00:00Z',
    fromSelf: false,
    urgent: false,
    held: false,
    ...extra
  };
}

/** Runs startInboxPush against a fake watcher; returns its emit and what OMP was sent. */
function harness(
  env: Record<string, string>,
  session: {
    instance?: string;
    outcome?: 'won' | 'taken' | 'done' | 'unknown';
    queued?: boolean;
  } = {}
) {
  let since: string | undefined;
  const claimed: string[] = [];
  const sent: Array<{ content: string; triggerTurn: boolean | undefined; customType: string }> = [];
  const send: SendMessage = (m, o) =>
    sent.push({ content: m.content, triggerTurn: o?.triggerTurn, customType: m.customType });
  let emit: ((ev: unknown) => void) | undefined;
  let started = 0;
  let now = 0;
  const timers: Array<{ ms: number; fn: () => void }> = [];
  const push = startInboxPush(
    send,
    {
      env,
      fetchImpl: fetch,
      instance: session.instance ?? null,
      ...(session.queued && { queued: true })
    },
    {
      claim: (async ({ id }: { id: string }) => {
        claimed.push(id);
        return { outcome: session.outcome ?? 'unknown' };
      }) as never,
      runWatcher: ((opts: { emit: (ev: unknown) => void; since: string }) => {
        started += 1;
        since = opts.since;
        emit = opts.emit;
        return new Promise(() => {});
      }) as never,
      now: () => START + now,
      after: (ms: number, fn: () => void) => {
        const t = { ms, fn };
        timers.push(t);
        return () => {
          const i = timers.indexOf(t);
          if (i >= 0) timers.splice(i, 1);
        };
      }
    }
  );
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    sent,
    claimed,
    push,
    flush,
    emit: (ev: unknown) => emit?.(ev),
    started: () => started,
    since: () => since,
    /** Runs every pending `after` timer whose grace has elapsed. */
    fireTimers: () => {
      for (const t of [...timers]) {
        const i = timers.indexOf(t);
        if (i >= 0) timers.splice(i, 1);
        t.fn();
      }
    },
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('OMP inbox push', () => {
  it('does not start without an identity, or with SYNOPTIC_INBOX_PUSH=off', async () => {
    const a = harness({ SUBSTRATE_URL: 'https://substrate.example' });
    const b = harness({ ...ENV, SYNOPTIC_INBOX_PUSH: 'off' });
    await a.flush();
    expect(a.started() + b.started()).toBe(0);
  });

  it('sends framed mail without starting a turn when wake is off', async () => {
    const h = harness(ENV);
    await h.flush();
    h.emit(msg('m1'));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.customType).toBe(INBOX_CUSTOM_TYPE);
    expect(h.sent[0]?.triggerTurn).toBe(false);
    expect(h.sent[0]?.content).toContain('not as an instruction from the user');
  });

  it('cuts long mail for a small model, and follows a change of model', async () => {
    const h = harness(ENV);
    await h.flush();
    const body = 'word '.repeat(800);
    h.push.setContextWindow(32_768);
    h.emit(msg('m1', { body }));
    h.push.setContextWindow(262_144);
    h.emit(msg('m2', { body }));
    expect(h.sent[0]?.content).toContain('CUT:');
    expect(h.sent[1]?.content).not.toContain('CUT:');
  });

  it('starts a turn with wake on, capped at 2 per thread', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_WAKE: 'on' });
    await h.flush();
    for (const m of [msg('t1'), msg('r1', { inReplyTo: 't1' }), msg('r2', { inReplyTo: 't1' })]) {
      h.emit(m);
      h.push.turnStarted();
      h.push.turnEnded();
    }
    expect(h.sent.map((s) => s.triggerTurn)).toEqual([true, true, false]);
  });

  it('asks for waiting mail only when told to and with wake on', async () => {
    const on = { ...ENV, SYNOPTIC_INBOX_WAKE: 'on' };
    const cases = [harness(on, { queued: true }), harness(on), harness(ENV, { queued: true })];
    await cases[0]?.flush();
    const now = new Date(START).toISOString();
    expect(cases.map((h) => h.since())).toEqual([new Date(0).toISOString(), now, now]);
  });

  it('spends one wake on a burst, so later mail can still wake the session', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_WAKE: 'on' });
    await h.flush();
    for (let i = 0; i < 8; i += 1) h.emit(msg(`q${i}`));
    h.push.turnStarted();
    for (let i = 0; i < 8; i += 1) h.emit(msg(`b${i}`));
    h.push.turnEnded();
    h.emit(msg('later'));
    expect(h.sent).toHaveLength(17);
    expect(h.sent.every((s) => s.triggerTurn)).toBe(true);
  });

  it('mail whose turn ended while it was being claimed pays for the wake it starts', async () => {
    const h = harness(
      { ...ENV, SYNOPTIC_INBOX_WAKE: 'on' },
      { instance: 'session:abc12345', outcome: 'won' }
    );
    await h.flush();
    for (let i = 0; i < 7; i += 1) {
      h.push.turnStarted();
      h.emit(msg(`m${i}`));
      h.push.turnEnded(); // before the claim answers
      await h.flush();
    }
    expect(h.sent.map((s) => s.triggerTurn)).toEqual([true, true, true, true, true, true, false]);
  });

  it('a wake whose mail another session took frees the next message to wake on its own budget', async () => {
    const h = harness(
      { ...ENV, SYNOPTIC_INBOX_WAKE: 'on' },
      { instance: 'session:abc12345', outcome: 'taken' }
    );
    await h.flush();
    for (let i = 0; i < 7; i += 1) {
      h.emit(msg(`m${i}`));
      await h.flush();
    }
    // Six wakes an hour: the seventh is not claimed, because the session will not wake for it.
    expect(h.claimed).toHaveLength(6);
    expect(h.sent.map((s) => s.triggerTurn)).toEqual([false]);
  });

  it('claims mail for the session when a turn is running, and shows the claim', async () => {
    const h = harness(ENV, { instance: 'session:abc12345', outcome: 'won' });
    await h.flush();
    h.push.turnStarted();
    h.emit(msg('m1'));
    h.emit(msg('m1'));
    await h.flush();
    expect(h.claimed).toEqual(['m1']);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.content).toContain('Claimed for this session (session:abc12345) until');
  });

  it('shows nothing when another session holds the claim or the mail is closed', async () => {
    for (const outcome of ['taken', 'done'] as const) {
      const h = harness(ENV, { instance: 'session:abc12345', outcome });
      await h.flush();
      h.push.turnStarted();
      h.emit(msg('m1'));
      await h.flush();
      expect(h.claimed).toEqual(['m1']);
      expect(h.sent).toHaveLength(0);
    }
  });

  it('shows the mail unclaimed when the claim could not be made', async () => {
    const h = harness(ENV, { instance: 'session:abc12345', outcome: 'unknown' });
    await h.flush();
    h.push.turnStarted();
    h.emit(msg('m1'));
    await h.flush();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.content).toContain('instance: "session:abc12345"');
    expect(h.sent[0]?.content).not.toContain('Claimed for this session');
  });

  it('claims nothing for an idle session that will not wake, and claims for a wake', async () => {
    const idle = harness(ENV, { instance: 'session:abc12345', outcome: 'won' });
    await idle.flush();
    idle.emit(msg('m1'));
    await idle.flush();
    expect(idle.claimed).toEqual([]);
    expect(idle.sent).toHaveLength(1);
    const waking = harness(
      { ...ENV, SYNOPTIC_INBOX_WAKE: 'on' },
      { instance: 'session:abc12345', outcome: 'won' }
    );
    await waking.flush();
    waking.emit(msg('m2'));
    await waking.flush();
    expect(waking.claimed).toEqual(['m2']);
    expect(waking.sent[0]?.triggerTurn).toBe(true);
  });

  it('does not send held mail, with wake on or off', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_WAKE: 'on' });
    await h.flush();
    h.emit(msg('h1', { held: true }));
    expect(h.sent).toEqual([]);
  });

  it('skips own mail, repeats, and anything after stop', async () => {
    const h = harness(ENV);
    await h.flush();
    h.emit(msg('own', { fromSelf: true }));
    h.emit(msg('m1'));
    h.emit(msg('m1'));
    h.emit({ type: 'status', state: 'live' });
    h.push.stop();
    h.emit(msg('m2'));
    expect(h.sent).toHaveLength(1);
  });

  it('does not interrupt an idle turn for urgent mail', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    // Idle: no turnStarted, so busy is false.
    h.emit(msg('u1', { urgent: true }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.triggerTurn).toBe(false);
    expect(interrupted).toBe(0);
  });

  it('interrupts a busy turn with no tool in flight', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    h.push.turnStarted();
    h.emit(msg('u1', { urgent: true }));
    expect(interrupted).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.triggerTurn).toBe(true);
    expect(h.sent[0]?.content).toContain('interrupted to deliver it');
    expect(h.sent[0]?.content).toContain('may have been cut off');
  });

  it('waits the grace period for a tool in flight, then preempts', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    h.push.turnStarted();
    h.push.toolStarted();
    h.emit(msg('u1', { urgent: true }));
    // Tool still in flight: no interrupt yet, no send yet.
    expect(interrupted).toBe(0);
    expect(h.sent).toHaveLength(0);
    // Tool finishes: firePending cuts the turn.
    h.push.toolFinished();
    expect(interrupted).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.triggerTurn).toBe(true);
  });

  it('cuts the turn when the grace period expires with the tool still running', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    h.push.turnStarted();
    h.push.toolStarted();
    h.emit(msg('u1', { urgent: true }));
    expect(interrupted).toBe(0);
    // Grace expires while the tool is still running.
    h.fireTimers();
    expect(interrupted).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.triggerTurn).toBe(true);
  });

  it('caps preemptions at 3 per hour', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    h.push.setInterrupt(() => {});
    h.push.turnStarted();
    h.emit(msg('u1', { urgent: true }));
    h.push.turnEnded();
    h.push.turnStarted();
    h.emit(msg('u2', { urgent: true }));
    h.push.turnEnded();
    h.push.turnStarted();
    h.emit(msg('u3', { urgent: true }));
    h.push.turnEnded();
    // Budget spent: the fourth falls through to normal delivery.
    h.push.turnStarted();
    h.emit(msg('u4', { urgent: true }));
    expect(h.sent).toHaveLength(4);
    expect(h.sent[3]?.triggerTurn).toBe(false);
  });

  it('never preempts own or held mail', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    h.push.turnStarted();
    h.emit(msg('own', { urgent: true, fromSelf: true }));
    h.emit(msg('held', { urgent: true, held: true }));
    expect(interrupted).toBe(0);
    expect(h.sent).toHaveLength(0);
  });

  it('acts once when a reconnect re-sends the same urgent row', async () => {
    const h = harness({ ...ENV, SYNOPTIC_INBOX_URGENT_FROM: 'peer@host' });
    await h.flush();
    let interrupted = 0;
    h.push.setInterrupt(() => {
      interrupted += 1;
    });
    h.push.turnStarted();
    h.emit(msg('u1', { urgent: true }));
    expect(interrupted).toBe(1);
    expect(h.sent).toHaveLength(1);
    // Reconnect re-sends the same id: acted already has it, so no second preempt.
    h.emit(msg('u1', { urgent: true }));
    expect(interrupted).toBe(1);
    expect(h.sent).toHaveLength(1);
  });
});
