#!/usr/bin/env node
// Human receipts use systemMessage. Only work this session won reaches the model.
import { createAgentAuth, makeSignedFetch } from './agent-auth.js';
import { readHookStdin } from './hook-io.js';
import { envWithLocalFallback } from './local-env.js';
import { mailHook } from './mail-hook.js';
import { sessionRoot } from './scope.js';

try {
  const { env } = envWithLocalFallback(process.env, { targetDir: sessionRoot(process.cwd()) });
  const auth = createAgentAuth(env);
  // STDERR, not stdout. Stdout here is injected as context on EVERY
  // prompt submit, so the cold-start's visible-comment treatment would repeat
  // the same warning into every turn of the session. Stderr says it once per
  // fire, where a harness surfaces it without spending context.
  if (auth.warning !== null) process.stderr.write(auth.warning);
  // The payload names the session, which tells this session's own claims from another's.
  const input = await readHookStdin(2000);
  const out = await mailHook({ input, env, fetchImpl: makeSignedFetch(auth.getAuthHeader) });
  if (Object.keys(out).length) process.stdout.write(JSON.stringify(out));
} catch {
  // Any failure = no context. Never block the prompt.
}
