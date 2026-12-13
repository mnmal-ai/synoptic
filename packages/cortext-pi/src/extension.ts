// Cortext — the Pi skin for the cortext coordination capability.
//
// Pi loads this module as an extension (`"pi": { "extensions": [...] }` in
// package.json, or `pi -e <dir>`) and calls the default export with its
// ExtensionAPI. OMP is a fork of Pi, so this is the OMP skin behind an adapter
// for the two seams where the harnesses differ:
// - `before_agent_start`: Pi's system prompt is one string built from named
//   sections. The cold-start goes in a `cortext` section and the per-prompt
//   lines (unread mail, recalled memory) in `cortext-turn`, so Pi patches only
//   the section that changed and the rest of the prompt stays cached.
// - OMP's `session_stop` is Pi's `agent_before_settle`: the unread-mail check
//   appends a message and asks for one continuation, at most once per user
//   prompt.
// Every other event has the same name and shape in both.

import cortext, { type OmpApi, type OmpContext } from '../../cortext-omp/src/extension.js';

/** The session entry the unread-mail check appends. */
export const NUDGE_CUSTOM_TYPE = 'cortext-inbox-check';

type BeforeAgentStart = {
  messageType: 'user' | 'custom';
  prompt?: string;
  systemPrompt: string;
  systemPromptOptions: { sections?: Record<string, string> };
};
type BeforeSettle = { entries: unknown[] };
type Handler = (event: never, ctx: OmpContext) => unknown;

/** The slice of Pi's ExtensionAPI this skin uses, typed locally so the build
 *  needs no Pi package. */
export type PiApi = {
  on(event: string, handler: Handler): void;
  sendMessage?: OmpApi['sendMessage'];
  getActiveTools?: () => string[];
};

export default function cortextPi(pi: PiApi, env: NodeJS.ProcessEnv = process.env): void {
  // Sessions the mail check has continued since their last user prompt. It
  // continues a session once per prompt, so mail cannot keep a turn running.
  const continued = new Set<string>();
  const on = (event: string, handler: (event: never, ctx: OmpContext) => Promise<unknown>) => {
    if (event === 'before_agent_start') {
      pi.on(event, (async (e: BeforeAgentStart, ctx: OmpContext) => {
        if (e.messageType === 'user') continued.delete(ctx.sessionManager.getSessionId());
        // A run started by pushed mail has no prompt, and still needs the sections.
        const out = (await handler(
          { reason: 'prompt', prompt: e.prompt, systemPrompt: [] } as never,
          ctx
        )) as { systemPrompt: string[] } | undefined;
        if (out === undefined) return;
        // The OMP skin returns the cold-start first, then the per-prompt lines.
        const [coldStart = '', ...turn] = out.systemPrompt;
        e.systemPromptOptions.sections ??= {};
        const sections = e.systemPromptOptions.sections;
        sections.cortext = coldStart;
        if (turn.length > 0) sections['cortext-turn'] = turn.join('\n\n');
        else delete sections['cortext-turn'];
      }) as Handler);
      return;
    }
    if (event === 'session_stop') {
      pi.on('agent_before_settle', (async (e: BeforeSettle, ctx: OmpContext) => {
        const id = ctx.sessionManager.getSessionId();
        const out = (await handler({ stop_hook_active: continued.has(id) } as never, ctx)) as
          | { additionalContext: string }
          | undefined;
        if (out === undefined) return undefined;
        continued.add(id);
        return {
          entries: [
            ...e.entries,
            {
              type: 'custom_message',
              customType: NUDGE_CUSTOM_TYPE,
              content: out.additionalContext,
              display: true
            }
          ],
          continue: true
        };
      }) as Handler);
      return;
    }
    pi.on(event, handler as Handler);
  };
  const api: Record<string, unknown> = { on };
  if (pi.sendMessage) api.sendMessage = pi.sendMessage.bind(pi);
  if (pi.getActiveTools) api.getActiveTools = pi.getActiveTools.bind(pi);
  cortext(api as unknown as OmpApi, env, 'pi');
}
