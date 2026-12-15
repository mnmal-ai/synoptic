import { describe, expect, it, vi } from 'vitest';

const started = vi.hoisted(() => ({ count: 0, stopped: 0, windows: [] as unknown[] }));
vi.mock('../src/inbox-push.js', () => ({
  startInboxPush: () => {
    started.count += 1;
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
