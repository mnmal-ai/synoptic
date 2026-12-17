import { describe, expect, it, vi } from 'vitest';

const started = vi.hoisted(() => ({
  count: 0,
  stopped: 0,
  windows: [] as unknown[],
  queued: [] as unknown[]
}));
vi.mock('../src/inbox-push.js', () => ({
  startInboxPush: (_send: unknown, access: { queued?: boolean }) => {
    started.count += 1;
    started.queued.push(access.queued);
    return {
      turnStarted() {},
      toolStarted() {},
      toolFinished() {},
      turnEnded() {},
      setInterrupt() {},
      setContextWindow(tokens: unknown) {
        started.windows.push(tokens);
      },
      stop() {
        started.stopped += 1;
      }
    };
  }
}));

import cortext, { type OmpApi, type OmpContext } from '../src/extension.js';

describe('the mail watcher starts with the first turn', () => {
  it('is not started at load, starts once, and restarts after a shutdown', async () => {
    const handlers = new Map<string, (e: unknown, c: OmpContext) => Promise<unknown>>();
    const pi = {
      on: (name: string, h: never) => handlers.set(name, h),
      sendMessage: () => {}
    } as unknown as OmpApi;
    cortext(pi, {});
    const ctx: OmpContext = {
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => 's1' },
      abort: () => {}
    };
    const fire = (name: string, event: unknown) => handlers.get(name)?.(event, ctx);

    expect(started.count).toBe(0);
    await fire('before_agent_start', { reason: 'prompt', systemPrompt: [] });
    await fire('before_agent_start', { reason: 'prompt', systemPrompt: [] });
    expect(started.count).toBe(1);

    await fire('session_shutdown', { type: 'session_shutdown' });
    expect(started.stopped).toBe(1);
    await fire('before_agent_start', { reason: 'prompt', systemPrompt: [] });
    expect(started.count).toBe(2);
  });

  it('tells the push the current model’s context window at every turn', async () => {
    const handlers = new Map<string, (e: unknown, c: OmpContext) => Promise<unknown>>();
    const pi = {
      on: (name: string, h: never) => handlers.set(name, h),
      sendMessage: () => {}
    } as unknown as OmpApi;
    cortext(pi, {});
    started.windows.length = 0;
    for (const model of [{ contextWindow: 32_768 }, { contextWindow: 262_144 }, undefined])
      await handlers.get('before_agent_start')?.(
        { reason: 'prompt', systemPrompt: [] },
        {
          cwd: process.cwd(),
          sessionManager: { getSessionId: () => 's3' },
          abort() {},
          ...(model && { model })
        }
      );
    expect(started.windows).toEqual([32_768, 262_144, undefined]);
  });

  it('is not started in a print-mode run', async () => {
    const handlers = new Map<string, (e: unknown, c: OmpContext) => Promise<unknown>>();
    const pi = {
      on: (name: string, h: never) => handlers.set(name, h),
      sendMessage: () => {}
    } as unknown as OmpApi;
    cortext(pi, {});
    const fire = (mode: string) =>
      handlers.get('before_agent_start')?.(
        { reason: 'prompt', systemPrompt: [] },
        { mode, cwd: process.cwd(), sessionManager: { getSessionId: () => 's2' }, abort() {} }
      );
    const before = started.count;
    await fire('print');
    expect(started.count).toBe(before);
    await fire('json');
    expect(started.count).toBe(before + 1);
  });
});

describe('mail waiting at session start', () => {
  const WAKE = { SYNOPTIC_INBOX_WAKE: 'on' };
  const load = (env: NodeJS.ProcessEnv, harness: string, mode: string) => {
    const handlers = new Map<string, (e: unknown, c: OmpContext) => Promise<unknown>>();
    const pi = {
      on: (name: string, h: never) => handlers.set(name, h),
      sendMessage: () => {}
    } as unknown as OmpApi;
    cortext(pi, env, harness);
    started.count = 0;
    started.queued.length = 0;
    started.windows.length = 0;
    const ctx = {
      mode,
      cwd: process.cwd(),
      sessionManager: { getSessionId: () => 's4' },
      abort() {},
      model: { contextWindow: 32_768 }
    };
    return (name: string, event: unknown) => handlers.get(name)?.(event, ctx);
  };
  const TURN = { reason: 'prompt', systemPrompt: [] };

  it('a Pi session listens before its first prompt, knowing the model’s window', async () => {
    const fire = load(WAKE, 'pi', 'tui');
    await fire('session_start', { reason: 'resume' });
    expect(started.queued).toEqual([true]);
    expect(started.windows).toEqual([32_768]);
    await fire('before_agent_start', TURN);
    expect(started.count).toBe(1);
  });

  it('an OMP session takes it with its first prompt', async () => {
    const fire = load(WAKE, 'omp', 'tui');
    await fire('session_start', {});
    expect(started.count).toBe(0);
    await fire('before_agent_start', TURN);
    expect(started.queued).toEqual([true]);
  });

  it('wake off, or a run nobody is at, does not start one early', async () => {
    for (const [env, mode] of [
      [{}, 'tui'],
      [WAKE, 'print'],
      [WAKE, 'json'],
      [WAKE, 'rpc']
    ] as const) {
      const fire = load(env, 'pi', mode);
      await fire('session_start', { reason: 'startup' });
      expect(started.count).toBe(0);
    }
    const fire = load(WAKE, 'pi', 'json');
    await fire('before_agent_start', TURN);
    expect(started.queued).toEqual([false]);
  });

  it('a reload does not hand the session its waiting mail again', async () => {
    const fire = load(WAKE, 'pi', 'tui');
    await fire('session_start', { reason: 'reload' });
    expect(started.count).toBe(0);
    await fire('before_agent_start', TURN);
    expect(started.queued).toEqual([false]);
  });
});
