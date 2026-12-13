import { describe, expect, it } from 'vitest';
import cortextPi, { NUDGE_CUSTOM_TYPE, type PiApi } from '../src/extension.js';

type Fn = (event: unknown, ctx: unknown) => Promise<unknown>;

function load(env: NodeJS.ProcessEnv) {
  const handlers = new Map<string, Fn>();
  const pi = { on: (name: string, h: unknown) => handlers.set(name, h as Fn) } as PiApi;
  cortextPi(pi, env);
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 's1' }, abort() {} };
  const fire = (name: string, event: unknown) => (handlers.get(name) as Fn)(event, ctx);
  return { handlers, fire };
}

describe('cortext Pi extension', () => {
  it('registers the settle boundary in place of the stop hook', () => {
    expect([...load({}).handlers.keys()].sort()).toEqual([
      'agent_before_settle',
      'agent_end',
      'agent_start',
      'before_agent_start',
      'session_before_compact',
      'session_shutdown',
      'tool_execution_end',
      'tool_execution_start'
    ]);
  });

  it('puts the cold-start in its own prompt section and leaves the prompt alone', async () => {
    const { fire } = load({});
    for (const messageType of ['user', 'custom']) {
      const event = {
        messageType,
        prompt: messageType === 'user' ? 'hello there' : undefined,
        systemPrompt: 'BASE',
        systemPromptOptions: { sections: { other: 'kept' } as Record<string, string> }
      };
      expect(await fire('before_agent_start', event)).toBeUndefined();
      expect(event.systemPromptOptions.sections.cortext).toContain('SUBSTRATE_URL not set');
      expect(event.systemPromptOptions.sections.other).toBe('kept');
      expect(event.systemPromptOptions.sections['cortext-turn']).toBeUndefined();
    }
  });

  it('leaves the settle boundary alone when no mail is waiting', async () => {
    expect(await load({}).fire('agent_before_settle', { entries: [] })).toBeUndefined();
  });

  it('exports the entry type the mail check appends', () => {
    expect(NUDGE_CUSTOM_TYPE).toBe('cortext-inbox-check');
  });
});
