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
// Every other event has the same name and shape in both. A session's first
// prompt also waits briefly for the substrate MCP tools, which Pi connects in
// the background, so the cold-start can name them.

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

/** How long a session's first prompt waits for the substrate MCP tools. Pi
 *  itself holds the first prompt up to 10 s for a directly exposed server. */
const TOOLS_WAIT_MS = 3000;
const TOOLS_POLL_MS = 100;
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
  // Sessions whose first prompt has had its wait for the substrate tools.
  const waited = new Set<string>();
  // Pi connects MCP servers in the background and runs before_agent_start
  // before they are up, so the first prompt would render a cold-start that
  // names no substrate tool. Skipped where no Substrate is configured.
  const toolsReady = async (id: string): Promise<void> => {
    if (waited.has(id) || !env.SUBSTRATE_URL || !pi.getActiveTools) return;
    waited.add(id);
    const until = Date.now() + TOOLS_WAIT_MS;
    while (Date.now() < until && !pi.getActiveTools().some((n) => /substrate/.test(n)))
      await new Promise((r) => setTimeout(r, TOOLS_POLL_MS));
  };
  const on = (event: string, handler: (event: never, ctx: OmpContext) => Promise<unknown>) => {
    if (event === 'before_agent_start') {
      pi.on(event, (async (e: BeforeAgentStart, ctx: OmpContext) => {
        if (e.messageType === 'user') continued.delete(ctx.sessionManager.getSessionId());
        await toolsReady(ctx.sessionManager.getSessionId());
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
      pi.on('agent_before_settle', (async (
        e: BeforeSettle,
        ctx: OmpContext & { mode?: string }
      ) => {
        // `pi -p` prints only the last answer, so a continuation for mail would
        // replace the answer to the prompt. The system prompt still names the mail.
        if (ctx.mode === 'print') return undefined;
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
