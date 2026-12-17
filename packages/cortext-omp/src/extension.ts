// Cortext — the OMP (oh-my-pi) skin for the cortext coordination capability.
//
// OMP loads this module as an extension (`"omp": { "extensions": [...] }` in
// package.json, or `omp -e <dir>`) and calls the default export with its
// ExtensionAPI. Two seams, the same ones the other skins have:
// - `before_agent_start` appends the synoptic cold-start to the system prompt.
//   OMP hands each preparation the BASE prompt and takes the returned array as
//   the replacement, chaining extensions in order, so appending on every
//   prompt never accumulates. Later prompts also carry the one-line inbox
//   summary; the first does not, because the cold-start renders ## Inbox.
// - `session_stop` (OMP's Stop hook, main agent only) continues the turn once
//   with the unread-mail reason. `stop_hook_active` bounds it to one
//   continuation per user prompt, and each message id nudges only once.
//
// - agent mail is pushed as it arrives (inbox-push.ts): steered into a turn
//   in progress, or with SYNOPTIC_INBOX_WAKE=on, a turn is started in an idle
//   session. SYNOPTIC_INBOX_PUSH=off turns the watcher off.
//
// - `session_before_compact` (every compaction, mid-turn included) saves the
//   steps being compacted away as an ExecutionCheckpoint and replaces OMP's
//   summary with a pointer at it. With no acknowledged write, OMP compacts as
//   it would without us.
//
// Not here yet: the conventions text (about
// 6k tokens, more than a small local model's whole first call), commands and
// tools. Identity and endpoint come from the launching env: SUBSTRATE_URL,
// SUBSTRATE_NAMESPACE, SUBSTRATE_AGENT_KEY_ID and SUBSTRATE_AGENT_KEY_PATH.
// Every handler swallows its own failure: the worst case is a session with no
// injected context, which is OMP without this extension.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentAuth, makeSignedFetch } from '../../synoptic/src/agent-auth.js';
import { autoRecallContext } from '../../synoptic/src/auto-recall.js';
import { runColdStart, truncateToBudget } from '../../synoptic/src/cold-start.js';
import { readOrNull } from '../../synoptic/src/fs-safe.js';
import { inboxStopNudge, promptHookContext } from '../../synoptic/src/inbox-hooks.js';
import { readInboxKnobs } from '../../synoptic/src/inbox-push.js';
import { projectSlug, sessionRoot } from '../../synoptic/src/scope.js';
import { sessionInstance, shortSessionId } from '../../synoptic/src/session.js';
import { parseMaxBytes, SESSION_START_BUDGET_MS } from '../../synoptic/src/session-start.js';
import {
  buildCheckpoint,
  closeTask,
  type Entry,
  lastRequest,
  type Message,
  mergeSteps,
  renderPointer,
  type Step,
  saveCheckpoint,
  type TaskRef
} from './checkpoint.js';
import { type InboxPush, type SendMessage, startInboxPush } from './inbox-push.js';

/** The slice of OMP's ExtensionAPI this skin uses, typed locally so the
 *  build needs no OMP package (it ships TS source that imports Bun). */
export type OmpContext = {
  cwd: string;
  sessionManager: { getSessionId(): string };
  /** Aborts the current agent operation (maps to session.abort). */
  abort(): void;
  /** Pi's run mode: 'tui', 'rpc', 'json' or 'print'. */
  mode?: string;
  /** The session's model. Pi documents `contextWindow` in tokens; a host without it gets whole mail. */
  model?: { contextWindow?: number };
};
type BeforeAgentStart = { reason: 'prompt' | 'revive'; prompt?: string; systemPrompt: string[] };
type SessionStop = { stop_hook_active: boolean };
type StopResult = { continue: true; additionalContext: string };
type BeforeCompact = {
  preparation: {
    firstKeptEntryId: string;
    tokensBefore: number;
    messagesToSummarize: Message[];
    turnPrefixMessages: Message[];
  };
  branchEntries: Entry[];
};
type CompactResult = {
  compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number };
};
export type OmpApi = {
  on(
    event: 'before_agent_start',
    handler: (
      event: BeforeAgentStart,
      ctx: OmpContext
    ) => Promise<{ systemPrompt: string[] } | undefined>
  ): void;
  on(
    event: 'session_stop',
    handler: (event: SessionStop, ctx: OmpContext) => Promise<StopResult | undefined>
  ): void;
  on(
    event: 'session_before_compact',
    handler: (event: BeforeCompact, ctx: OmpContext) => Promise<CompactResult | undefined>
  ): void;
  on(
    event: 'session_shutdown',
    handler: (event: { type: 'session_shutdown' }, ctx: OmpContext) => Promise<void> | void
  ): void;
  on(
    event: 'session_start',
    handler: (event: { reason?: string }, ctx: OmpContext) => Promise<void> | void
  ): void;
  on(event: 'agent_start', handler: () => Promise<void> | void): void;
  on(event: 'agent_end', handler: () => Promise<void> | void): void;
  on(event: 'tool_execution_start', handler: () => Promise<void> | void): void;
  on(event: 'tool_execution_end', handler: () => Promise<void> | void): void;
  sendMessage?: SendMessage;
  getActiveTools?: () => string[];
};

/** An inbox read at a prompt or a stop loses its line, never the turn. */
const INBOX_TIMEOUT_MS = 3000;

/** Under OMP's 30 s handler timeout, with room for the fallback to start. */
const SAVE_TIMEOUT_MS = 20_000;

/** OMP's session_shutdown handler budget is 2 s, with room for the close to
 *  land before teardown ends. */
const SHUTDOWN_TIMEOUT_MS = 1_800;

const NUDGE_HEADER =
  '[Automated end-of-turn check by the cortext extension. This is NOT a message from the user.]';

/** Recorded in HostInstall. dist/extension.js sits one level below package.json. */
const OWN_VERSION: string | null = (() => {
  try {
    const raw = readOrNull(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
    return raw === null ? null : ((JSON.parse(raw) as { version?: string }).version ?? null);
  } catch {
    return null;
  }
})();

/**
 * Leads the cold-start: small models abandon a tool after one rejected call.
 * Empty when the session has no substrate tool, and `act` is named only when the
 * session has it (OMP calls it `mcp__substrate_act`), so a session is never told
 * to use a tool it lacks. The rule covers the context store, not the repo's code.
 */
export function substrateAccessLine(toolNames: readonly unknown[]): string {
  const names = toolNames.filter((n) => typeof n === 'string' && /substrate/.test(n)) as string[];
  if (names.length === 0) return '';
  const act = names.some((n) => /substrate.*_act$/.test(n));
  return (
    `Substrate access: read and write the context store only through the substrate MCP tools (${act ? 'act, ' : ''}query, mutate, recall, schema, run). ` +
    (act
      ? 'For context-store writes and simple lookups use act first, with a short sketch: ' +
        '`close Todo #12`, `create Todo title="…" area=x priority=high project=<repo>`, ' +
        "`find Todo status=open fields=title`. `? Todo` lists a type's actions. "
      : '') +
    'When a call is rejected, read the error, fix the payload and call the same tool again. ' +
    'To reach the context store, never import the Substrate SDK, read a key file or hand-sign HTTP requests.\n\n'
  );
}

/** The session's tool names, or none when OMP does not say. */
function toolNames(pi: OmpApi): readonly unknown[] {
  try {
    const names = pi.getActiveTools?.();
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

function offlineNote(env: NodeJS.ProcessEnv): string {
  if (!env.SUBSTRATE_URL) return '<!-- synoptic cold-start skipped: SUBSTRATE_URL not set -->\n';
  return '<!-- synoptic cold-start unavailable (timeout or unreachable Substrate) -->\n';
}

/** `work`, or `fallback` when it fails or outlasts `ms`. Never rejects. */
function bounded<T>(work: () => Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gate = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  const run = Promise.resolve()
    .then(work)
    .catch(() => fallback);
  return Promise.race([run, gate]).finally(() => clearTimeout(timer));
}

function access(env: NodeJS.ProcessEnv) {
  const auth = createAgentAuth(env, undefined);
  return { env, auth, fetchImpl: makeSignedFetch(auth.getAuthHeader) as typeof fetch };
}

async function renderColdStart(
  env: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
  tools: readonly unknown[],
  harness: string
): Promise<string> {
  const { auth, fetchImpl } = access(env);
  // The repo root, not the directory OMP started in: project scope lives there.
  const root = sessionRoot(cwd);
  const doc = await runColdStart({
    substrateUrl: env.SUBSTRATE_URL,
    namespace: env.SUBSTRATE_NAMESPACE ?? 'cortext',
    projectSlug: projectSlug(root, env),
    nowMs: Date.now(),
    fetchImpl,
    agentKid: env.SUBSTRATE_AGENT_KEY_ID ?? null,
    cwd: root,
    pluginRoot: null,
    // readFile feeds only Claude Code checks (the .claude/ fragment and
    // CLAUDE.md imports), which are noise to an OMP session.
    readFile: null,
    listDir: null,
    cacheDir: null,
    sessionId,
    pluginVersion: OWN_VERSION,
    harness,
    tasks: true,
    hostReport: env.SYNOPTIC_HOST_REPORT !== 'off',
    env,
    authWarning: auth.warning ?? null
  });
  // It rides in the system prompt of every request, so the byte cap matters.
  return truncateToBudget(
    (auth.warning ?? '') + substrateAccessLine(tools) + doc,
    parseMaxBytes(env.SYNOPTIC_COLD_START_MAX_BYTES)
  );
}

/**
 * Registers the skin's handlers on `pi`. `harness` is the name recorded in
 * HostInstall and the middle of the checkpoint switch, `SYNOPTIC_<HARNESS>_COMPACT`.
 */
export default function cortext(
  pi: OmpApi,
  env: NodeJS.ProcessEnv = process.env,
  harness = 'omp'
): void {
  // A promise per session, so overlapping preparations share one render.
  const renders = new Map<string, Promise<string>>();
  const nudged = new Map<string, Set<string>>();
  // Memory rows already shown by the automatic recall, per session.
  const recalled = new Map<string, Set<string>>();
  // The session's Task lives in memory, so a restarted OMP opens a new Task;
  // persist it in the session if that proves noisy.
  const tasks = new Map<string, TaskRef>();
  // Every step compacted so far, per session, so each pointer carries them all.
  const history = new Map<string, Step[]>();
  // Off by default: the checkpoint feature is opt-in via SYNOPTIC_OMP_COMPACT=on.
  const compactOn = env[`SYNOPTIC_${harness.toUpperCase()}_COMPACT`] === 'on';

  const idle: InboxPush = {
    turnStarted() {},
    toolStarted() {},
    toolFinished() {},
    turnEnded() {},
    setInterrupt() {},
    setContextWindow() {},
    stop() {}
  };
  let push = idle;
  // A reload keeps the session, which has been handed its waiting mail already.
  let reloaded = false;
  // Never started at load: the watcher holds a stream open, and an omp command
  // that opens no session never fires session_shutdown to close it.
  const startPush = (ctx: OmpContext): void => {
    if (push === idle) {
      try {
        const send = pi.sendMessage?.bind(pi);
        if (send)
          push = startInboxPush(send, {
            ...access(env),
            instance: sessionInstance(ctx.sessionManager.getSessionId()),
            // Only a session a person is at: scripted runs and OMP's subagents are not 'tui'.
            queued: ctx.mode === 'tui' && !reloaded
          });
      } catch {
        // No push: the prompt summary and the stop check still surface mail.
      }
    }
    // Hand the interrupt to the push bridge so urgent mail can cut the turn.
    push.setInterrupt(() => ctx.abort());
    // Read at every turn, because the user can change the model in a session.
    push.setContextWindow(ctx.model?.contextWindow);
  };
  // With wake on, a Pi session is listening before its first prompt, so waiting mail can start
  // a turn. OMP waits for the first prompt: it runs no before_agent_start for a turn that mail
  // starts, so that turn would act on the mail without the cold-start's rules.
  pi.on('session_start', (event, ctx) => {
    reloaded = event.reason === 'reload';
    if (harness === 'pi' && ctx.mode === 'tui' && !reloaded && readInboxKnobs(env).wake)
      startPush(ctx);
  });
  pi.on('agent_start', () => push.turnStarted());
  pi.on('agent_end', () => push.turnEnded());
  pi.on('tool_execution_start', () => push.toolStarted());
  pi.on('tool_execution_end', () => push.toolFinished());
  pi.on('session_shutdown', async (_event, ctx) => {
    push.stop();
    push = idle;
    try {
      const id = ctx.sessionManager.getSessionId();
      const task = tasks.get(id);
      if (task === undefined || !env.SUBSTRATE_URL) return;
      const namespace = env.SUBSTRATE_NAMESPACE ?? 'cortext';
      await bounded(
        () =>
          closeTask(
            {
              substrateUrl: env.SUBSTRATE_URL as string,
              namespace,
              project: projectSlug(sessionRoot(ctx.cwd), env) ?? null,
              fetchImpl: access(env).fetchImpl
            },
            task
          ),
        SHUTDOWN_TIMEOUT_MS,
        false
      );
      tasks.delete(id);
    } catch {
      // Teardown must not fail on a refused close.
    }
  });

  pi.on('before_agent_start', async (event, ctx) => {
    try {
      // A print-mode run prints only its last assistant message, and pushed mail
      // either lands after it or is answered in its place. The mail stays unread.
      if (ctx.mode !== 'print') startPush(ctx);
      // A revived subagent's result is discarded.
      if (event.reason !== 'prompt') return undefined;
      const id = ctx.sessionManager.getSessionId();
      let doc = renders.get(id);
      const later = doc !== undefined;
      if (doc === undefined) {
        doc = bounded(
          () => renderColdStart(env, ctx.cwd, id, toolNames(pi), harness),
          SESSION_START_BUDGET_MS,
          offlineNote(env)
        );
        renders.set(id, doc);
      }
      const parts = [await doc];
      if (later)
        parts.push(
          await bounded(
            () => promptHookContext({ ...access(env), sessionId: id }),
            INBOX_TIMEOUT_MS,
            ''
          )
        );
      const seen = recalled.get(id) ?? new Set<string>();
      recalled.set(id, seen);
      parts.push(
        await autoRecallContext({
          env,
          prompt: event.prompt,
          project: projectSlug(sessionRoot(ctx.cwd), env),
          fetchImpl: access(env).fetchImpl,
          seen
        })
      );
      const add = parts.filter((p) => p.length > 0);
      return add.length > 0 ? { systemPrompt: [...event.systemPrompt, ...add] } : undefined;
    } catch {
      return undefined;
    }
  });

  pi.on('session_stop', async (event, ctx) => {
    try {
      if (event.stop_hook_active) return undefined;
      const nudge = await bounded(
        () => inboxStopNudge({ ...access(env), sessionId: ctx.sessionManager.getSessionId() }),
        INBOX_TIMEOUT_MS,
        null
      );
      if (nudge === null) return undefined;
      const id = ctx.sessionManager.getSessionId();
      const done = nudged.get(id) ?? new Set<string>();
      if (nudge.ids.every((m: string) => done.has(m))) return undefined;
      for (const m of nudge.ids) done.add(m);
      nudged.set(id, done);
      return { continue: true, additionalContext: `${NUDGE_HEADER}\n${nudge.reason}` };
    } catch {
      return undefined;
    }
  });

  pi.on('session_before_compact', async (event, ctx) => {
    try {
      if (!compactOn || !env.SUBSTRATE_URL) return undefined;
      const { preparation } = event;
      const cp = buildCheckpoint([
        ...preparation.messagesToSummarize,
        ...preparation.turnPrefixMessages
      ]);
      if (cp === null) return undefined;
      const id = ctx.sessionManager.getSessionId();
      const request = lastRequest(event.branchEntries);
      // Appended whether or not this save lands: the steps happened either way.
      const all = mergeSteps(history.get(id) ?? [], cp.steps);
      history.set(id, all);
      const namespace = env.SUBSTRATE_NAMESPACE ?? 'cortext';
      const saved = await bounded(
        () =>
          saveCheckpoint(
            {
              substrateUrl: env.SUBSTRATE_URL as string,
              namespace,
              project: projectSlug(sessionRoot(ctx.cwd), env) ?? null,
              fetchImpl: access(env).fetchImpl
            },
            tasks.get(id) ?? null,
            cp,
            // Not the request: a Task title is readable by every agent in the namespace.
            `${harness.toUpperCase()} session ${shortSessionId(id)}`
          ),
        SAVE_TIMEOUT_MS,
        null
      );
      if (saved === null) return undefined;
      tasks.set(id, saved.task);
      return {
        compaction: {
          summary: renderPointer(saved.task, saved.revision, request, all, cp.note),
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore
        }
      };
    } catch {
      return undefined;
    }
  });
}
