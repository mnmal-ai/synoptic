#!/usr/bin/env node
// Claude Code consumes structured prompt output. The standalone Muse entries
// keep their original text prompt and JSON Stop protocols.
import { createAgentAuth, makeSignedFetch } from '../../synoptic/src/agent-auth.js';
import { readHookStdin } from '../../synoptic/src/hook-io.js';
import { envWithLocalFallback } from '../../synoptic/src/local-env.js';
import { mailCommand, mailHook, unavailable } from '../../synoptic/src/mail-hook.js';
import { sessionRoot } from '../../synoptic/src/scope.js';

// For a blocked prompt Claude Code shows the person `reason` and drops
// `systemMessage`. Neither reaches the model.
const commandOutput = ({ decision, reason, systemMessage }) => ({
  decision,
  reason: systemMessage ?? reason,
  hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true }
});

let input;
try {
  input = await readHookStdin(2000);
  if (!['UserPromptSubmit', 'Stop'].includes(input?.hook_event_name)) process.exit(0);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const { env } = envWithLocalFallback(process.env, { targetDir: sessionRoot(cwd) });
  const auth = createAgentAuth(env);
  if (auth.warning) process.stderr.write(auth.warning);
  const out = await mailHook({ input, env, fetchImpl: makeSignedFetch(auth.getAuthHeader) });
  if (mailCommand(input)) process.stdout.write(JSON.stringify(commandOutput(out)));
  else if (Object.keys(out).length) process.stdout.write(JSON.stringify(out));
} catch {
  if (mailCommand(input)) process.stdout.write(JSON.stringify(commandOutput(unavailable)));
}
