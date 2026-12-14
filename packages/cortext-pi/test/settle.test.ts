import { expect, it, vi } from 'vitest';

type Fn = (event: unknown, ctx: unknown) => Promise<unknown>;

// A stand-in skin whose mail check always has new mail, as when mail keeps arriving.
vi.mock('../../cortext-omp/src/extension.js', () => ({
  default: (pi: { on(name: string, h: Fn): void }) => {
    pi.on('before_agent_start', async () => undefined);
    pi.on('session_stop', async (e) =>
      (e as { stop_hook_active: boolean }).stop_hook_active
        ? undefined
        : { continue: true, additionalContext: 'new mail' }
    );
  }
}));

it('continues a session for mail once per user prompt', async () => {
  const { default: cortextPi } = await import('../src/extension.js');
  const handlers = new Map<string, Fn>();
  cortextPi({ on: (name, h) => handlers.set(name, h as unknown as Fn) }, {});
  const ctx = { cwd: '.', sessionManager: { getSessionId: () => 's1' }, abort() {} };
  const settle = () => (handlers.get('agent_before_settle') as Fn)({ entries: ['kept'] }, ctx);
  const start = (messageType: string) =>
    (handlers.get('before_agent_start') as Fn)({ messageType, systemPromptOptions: {} }, ctx);

  const first = (await settle()) as { entries: unknown[]; continue: boolean };
  expect(first.continue).toBe(true);
  expect(first.entries).toHaveLength(2);
  expect(first.entries[0]).toBe('kept');
  expect(await settle()).toBeUndefined();
  // A run started by pushed mail does not reset it; a user prompt does.
  await start('custom');
  expect(await settle()).toBeUndefined();
  await start('user');
  expect(await settle()).toMatchObject({ continue: true });
});

it('does not continue a print-mode run, whose output is only the last answer', async () => {
  const { default: cortextPi } = await import('../src/extension.js');
  const handlers = new Map<string, Fn>();
  cortextPi({ on: (name, h) => handlers.set(name, h as unknown as Fn) }, {});
  const ctx = (mode: string) => ({ mode, cwd: '.', sessionManager: { getSessionId: () => 's2' } });
  const settle = (mode: string) =>
    (handlers.get('agent_before_settle') as Fn)({ entries: [] }, ctx(mode));
  expect(await settle('print')).toBeUndefined();
  expect(await settle('json')).toMatchObject({ continue: true });
});
