#!/usr/bin/env node
// Human receipts use systemMessage. Only work this session won reaches the model.
import { createAgentAuth, makeSignedFetch } from './agent-auth.js';
import { readHookStdin } from './hook-io.js';
import { envWithLocalFallback } from './local-env.js';
import { mailHook } from './mail-hook.js';
import { sessionRoot } from './scope.js';

try {
  // Waits for the whole payload (the harness closes stdin, so this is
  // normally instant). A late or partial payload would lose stop_hook_active,
  // the flag that stops this hook blocking again; with no event name the
  // payload is not trusted and the stop is allowed.
  const input = await readHookStdin(2000);
  if (typeof input?.hook_event_name !== 'string') process.exit(0);
  const start = typeof input?.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd();
  const { env } = envWithLocalFallback(process.env, { targetDir: sessionRoot(start) });
  const auth = createAgentAuth(env);
  // STDERR, not stdout — this hook's stdout is a JSON decision the
  // harness parses, so a warning prepended there is a parse error rather than a
  // message. The no-throw contract in agent-auth.js promises a configured-and-
  // broken key degrades VISIBLY; without this the inbox simply stops rendering
  // under a read-gated deployment and nothing says why.
  if (auth.warning !== null) process.stderr.write(auth.warning);
  const out = await mailHook({ input, env, fetchImpl: makeSignedFetch(auth.getAuthHeader) });
  if (Object.keys(out).length) process.stdout.write(JSON.stringify(out));
} catch {
  // Any failure = allow the stop. A hook bug must never wedge a session.
}
