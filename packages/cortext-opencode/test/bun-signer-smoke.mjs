// Run under `bun`: creates agent auth from the ML-DSA key named by SUBSTRATE_AGENT_KEY_PATH
// (Bun before 1.4 cannot sign it, so the signer is the node child there) and sends one request with its token.
// Usage: SUBSTRATE_URL=<url> SUBSTRATE_AGENT_KEY_PATH=<pem> SUBSTRATE_AGENT_KEY_ID=<kid> bun test/bun-signer-smoke.mjs
import { createAgentAuth, makeSignedFetch } from '../../synoptic/src/agent-auth.js';

const auth = createAgentAuth(process.env);
if (auth.warning) {
  console.error(auth.warning);
  process.exit(1);
}
const res = await makeSignedFetch(auth.getAuthHeader, fetch)(process.env.SUBSTRATE_URL, {});
process.exit(res.ok ? 0 : 1);
