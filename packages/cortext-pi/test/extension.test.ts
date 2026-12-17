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
      'session_start',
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

  it('waits on the first prompt for the substrate tools, then names them', async () => {
    const handlers = new Map<string, Fn>();
    let calls = 0;
    const pi = {
      on: (name: string, h: unknown) => handlers.set(name, h as Fn),
      // As in Pi: no MCP tool yet when the first prompt's hook starts.
      getActiveTools: () => (++calls > 3 ? ['read', 'mcp__substrate__act'] : ['read'])
    } as PiApi;
    // Nothing listens on port 9, so the store read fails at once.
    cortextPi(pi, { SUBSTRATE_URL: 'http://127.0.0.1:9', SYNOPTIC_HOST_REPORT: 'off' });
    const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 's1' }, abort() {} };
    const event = {
      messageType: 'user',
      prompt: 'hello there',
      systemPrompt: 'BASE',
      systemPromptOptions: { sections: {} as Record<string, string> }
    };
    await (handlers.get('before_agent_start') as Fn)(event, ctx);
    expect(calls).toBeGreaterThan(3);
    expect(event.systemPromptOptions.sections.cortext).toContain('Substrate access');
    expect(event.systemPromptOptions.sections.cortext).toContain('use act first');
  });

  it('leaves the settle boundary alone when no mail is waiting', async () => {
    expect(await load({}).fire('agent_before_settle', { entries: [] })).toBeUndefined();
  });

  it('exports the entry type the mail check appends', () => {
    expect(NUDGE_CUSTOM_TYPE).toBe('cortext-inbox-check');
  });
});
