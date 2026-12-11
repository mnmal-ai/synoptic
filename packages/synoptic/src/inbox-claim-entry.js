#!/usr/bin/env node
// Claims one message for one session and prints the outcome as a JSON line:
// `node inbox-claim.mjs <message id> <instance>`. The cortext hooks module runs it before it hands
// mail to a session, because that module has no signing key. Signs as the session's own kid.
// Always exits 0 with one line; anything that goes wrong is the outcome `unknown`.
import { createAgentAuth, makeSignedFetch } from './agent-auth.js';
import { claimMessage } from './inbox-claim.js';
import { envWithLocalFallback } from './local-env.js';
import { sessionRoot } from './scope.js';

let result = { outcome: 'unknown' };
try {
  const [id, instance] = process.argv.slice(2);
  const { env } = envWithLocalFallback(process.env, { targetDir: sessionRoot(process.cwd()) });
  const auth = createAgentAuth(env);
  if (auth.warning !== null) process.stderr.write(auth.warning);
  result = await claimMessage({
    env,
    id,
    instance,
    fetchImpl: makeSignedFetch(auth.getAuthHeader)
  });
} catch (err) {
  process.stderr.write(`inbox-claim: ${err instanceof Error ? err.message : String(err)}\n`);
}
// Exit through the write callback so the line has flushed (async pipes).
process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
