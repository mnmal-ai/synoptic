// Agent-identity signing for the cold-start hook. JS port of substrate's apps/substrate/src/mcp/agent-jwt.ts — same env vars
// (SUBSTRATE_AGENT_KEY_PATH = path to an Ed25519 or ML-DSA-65 private PEM, SUBSTRATE_AGENT_KEY_ID =
// registry key id), same claim shape the stack's verifier requires (header alg
// taken from the key type, EdDSA or ML-DSA-65, with kid; payload with sub, iat, exp, an EXPLICIT ns claim — a
// verify-time invariant for Ed25519 tokens — and capabilities).
//
// One deliberate divergence from the MCP version: the MCP server FAILS LOUD
// (throws at construction) on a configured-but-broken key, because it is
// long-lived and silent anonymous WRITES are the threat. These hooks only
// READ and must never block a session — so a broken key yields a VISIBLE
// warning plus anonymous fallback. Under a read-gated deployment the anonymous
// reads then fail visibly anyway.
//
// THE CLAIM IS AN OPT-IN, not a constant. `SUBSTRATE_AGENT_CAPABILITIES` /
// `SYNOPTIC_AGENT_NAMESPACES` override the defaults, or `opts` for a programmatic
// caller. Env-driven because a hook receives env and nothing else — the OpenCode
// V2 skin is the exception: it passes `opts.kid` / `opts.key` from plugin config
// (`ctx.options`), because a per-project identity cannot live in a shared
// process env, and opts win over env. The defaults
// are unchanged and right for every cold-start identity in the fleet; the
// override exists for the identity they are wrong for — see DEFAULT_CAPABILITIES
// for why a too-NARROW claim is the dangerous direction.
//
// `warning` is RETURNED rather than written, because the right channel differs
// per caller and only the caller knows it: the cold-start prepends it
// to its injected context, the inbox hooks send it to stderr (their stdout is a
// parsed JSON decision / per-turn injected context), and the audit threads it
// into `auditAuthority` so a broken key file is diagnosed as a broken key file
// rather than as absent wiring. What is NOT acceptable is dropping it.

import { spawnSync } from 'node:child_process';
import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { substrateFetch } from '@mnmal-ai/substrate/client';

const TTL_SECONDS = 3600; // 1h token; refreshed when within 60s of expiry.
const REFRESH_SKEW = 60;

/**
 * What this identity CLAIMS when nothing overrides it.
 *
 * The claim is narrowed by the kid's _system/Key row — the server does
 * `intersectList(claimed, row.capabilities)` — so the row is the authority and
 * the token only asks. A token can never widen itself, which is why claiming a
 * superset is safe.
 *
 * THE HAZARD RUNS THE OTHER WAY, and it is why these stopped being hardcoded.
 * A claim that OMITS what the row grants intersects it AWAY. An identity
 * registered `admin` against a fixed `['read','mutate']` claim mints a token
 * carrying NOTHING: `/substrate/v1/whoami` answers, the identity is verified and
 * correctly attributed, and every `/substrate/v1/query` returns
 * `{"code":"forbidden","required":"read","have":[]}`.
 *
 * These remain the DEFAULTS because they are right for every cold-start
 * identity in the fleet — the hooks only read, and `mutate` is there for the
 * mailbox ack path. The override exists for the identity the defaults are
 * wrong for.
 */
const DEFAULT_CAPABILITIES = ['read', 'mutate'];
const DEFAULT_NAMESPACES = ['*'];

/**
 * Parse a comma-separated env override into a claim list.
 * Returns `null` for unset/blank, so an empty string cannot silently mint a
 * zero-capability token — which is the exact failure this whole area is about.
 */
function claimList(raw) {
  if (typeof raw !== 'string') return null;
  const items = raw
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
  return items.length === 0 ? null : items;
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// JWT header alg for each supported key type.
const ALG_BY_KEY_TYPE = { ed25519: 'EdDSA', 'ml-dsa-65': 'ML-DSA-65' };

// Run as `node --input-type=module -e` for runtimes that cannot sign ML-DSA (Bun before 1.4). Reads
// { keyPath, kid, ns, capabilities, aud } as JSON on stdin and writes { jwt, exp } to stdout.
// The key stays in its file. Any failure exits 1 with the reason and the OpenSSL version on stderr.
const SIGNER_JS = `
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
try {
  const { keyPath, kid, ns, capabilities, aud } = JSON.parse(readFileSync(0, 'utf8'));
  const key = createPrivateKey(readFileSync(keyPath, 'utf8'));
  const alg = { ed25519: 'EdDSA', 'ml-dsa-65': 'ML-DSA-65' }[key.asymmetricKeyType];
  if (alg === undefined) throw new Error('key type ' + key.asymmetricKeyType + ' is not ML-DSA-65 or EdDSA');
  const b64url = (b) => Buffer.from(b).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ${TTL_SECONDS};
  const input = b64url(JSON.stringify({ alg, typ: 'JWT', kid })) + '.' +
    b64url(JSON.stringify({ sub: kid, aud, iat: now, exp, ns, capabilities }));
  process.stdout.write(JSON.stringify({ jwt: input + '.' + b64url(sign(null, Buffer.from(input), key)), exp }));
} catch (err) {
  process.stderr.write(String(err?.message ?? err) + ' (openssl ' + process.versions.openssl + ')');
  process.exit(1);
}
`;

const SIGNER_TIMEOUT_MS = 10000;
const PROBE_AUDIENCE = 'http://localhost';
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Mint through a `node` child. Returns `{ jwt, exp }`, or throws an Error saying what failed:
 * a missing binary, a non-zero exit with the child's stderr, or stdout that is not a JWT.
 */
function mintViaNode(nodePath, keyPath, alg, kid, ns, capabilities, aud) {
  const r = spawnSync(nodePath, ['--input-type=module', '-e', SIGNER_JS], {
    input: JSON.stringify({ keyPath, kid, ns, capabilities, aud }),
    encoding: 'utf8',
    timeout: SIGNER_TIMEOUT_MS
  });
  if (r.error?.code === 'ETIMEDOUT') {
    throw new Error(`signer child ${nodePath} timed out after ${SIGNER_TIMEOUT_MS / 1000} s`);
  }
  // A child that exits before reading stdin yields EPIPE; its status and stderr below say why.
  if (r.error && !(r.error.code === 'EPIPE' && (r.status !== null || r.signal !== null))) {
    throw new Error(
      `cannot run node at ${nodePath} (${r.error.code ?? r.error.message}); set SUBSTRATE_NODE_PATH to a node binary with ML-DSA support`
    );
  }
  if (r.status !== 0) {
    const how = r.status === null ? `was killed by ${r.signal}` : `failed with status ${r.status}`;
    throw new Error(
      `signer child ${nodePath} ${how}: ${String(r.stderr ?? '')
        .trim()
        .slice(0, 300)} (ML-DSA-65 needs a node with OpenSSL >= 3.5; set SUBSTRATE_NODE_PATH)`
    );
  }
  let out;
  try {
    out = JSON.parse(r.stdout);
    const header = JSON.parse(Buffer.from(out.jwt.split('.')[0], 'base64url').toString('utf8'));
    if (!JWT_SHAPE.test(out.jwt) || header.alg !== alg || !Number.isFinite(out.exp))
      throw new Error();
  } catch {
    throw new Error(`signer child ${nodePath} wrote something other than a ${alg} JWT`);
  }
  return { jwt: out.jwt, exp: out.exp };
}

// Node-child tokens, shared by every createAgentAuth in this process: the skins rebuild their auth
// per turn, and each construction would otherwise spawn a child.
const nodeTokens = new Map();

function mint(kid, key, alg, ns, capabilities, aud) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + TTL_SECONDS;
  const header = b64url(Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid }), 'utf8'));
  const payload = b64url(
    Buffer.from(JSON.stringify({ sub: kid, aud, iat: now, exp, ns, capabilities }), 'utf8')
  );
  const signingInput = `${header}.${payload}`;
  const sig = cryptoSign(null, Buffer.from(signingInput, 'utf8'), key);
  return { jwt: `${signingInput}.${b64url(sig)}`, exp };
}

const LOOPBACK = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;

/**
 * The origin a token for `url` names as its `aud`. Throws rather than mint a
 * token without one, or one bound for plain http to a non-loopback host, where
 * the network can read it. Same rule as substrate-client's `tokenAudience`.
 */
function audienceOf(url) {
  const raw = typeof url === 'object' && url !== null && 'url' in url ? url.url : url;
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    throw new Error(`cannot mint an agent token without an audience: '${raw}' is not a URL`);
  }
  if (
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && LOOPBACK.test(parsed.hostname))
  ) {
    return parsed.origin;
  }
  throw new Error(
    `refusing to send an agent token to ${parsed.origin}: use https, or plain http only to a loopback host`
  );
}

function misconfigured(detail) {
  return {
    claim: null,
    getAuthHeader: () => null,
    warning: `<!-- agent identity misconfigured: ${detail} — reads are anonymous -->\n`
  };
}

/**
 * Build the hook's auth state from env, with `opts.kid` / `opts.key` overrides
 * (the OpenCode V2 skin delivers identity through plugin config — `ctx.options`
 * — because a per-project identity cannot live in a shared process env; opts
 * win over env).
 * @returns {{ getAuthHeader: () => string|null, warning: string|null }}
 *   - both unset (env and opts) → anonymous, no warning (the supported open mode)
 *   - both set + key loads → getAuthHeader yields `Bearer <jwt>` (cached, refreshed near expiry)
 *   - anything in between → anonymous + visible warning, never a throw
 *
 * The warning names the `options.*` spelling only when `opts` was passed at
 * all. A Claude hook is a spawned process that receives env and
 * nothing else, so naming a plugin option there points at a setting its
 * operator cannot reach. The OpenCode skin always passes an identity object,
 * even an empty one, because that seam exists for it.
 */
export function createAgentAuth(env, opts) {
  const hasOptionsSeam = opts !== undefined;
  opts ??= {};
  // All or nothing: an options identity never borrows the other half
  // from env. Mixing paired one identity's kid with another's key, so every
  // token failed verification and the cold-start read as "unreachable". The
  // Codex skin refuses the same mix.
  const optionsIdentity =
    (opts.kid !== undefined && opts.kid !== null && opts.kid !== '') ||
    (opts.key !== undefined && opts.key !== null && opts.key !== '');
  const keyPath = optionsIdentity ? opts.key : env.SUBSTRATE_AGENT_KEY_PATH;
  const kid = optionsIdentity ? opts.kid : env.SUBSTRATE_AGENT_KEY_ID;
  const hasKey = typeof keyPath === 'string' && keyPath !== '';
  const hasKid = typeof kid === 'string' && kid !== '';
  if (!hasKey && !hasKid) return { getAuthHeader: () => null, warning: null, claim: null };
  if (!hasKey || !hasKid) {
    const [envName, optionName] = hasKey
      ? ['SUBSTRATE_AGENT_KEY_ID', 'options.kid']
      : ['SUBSTRATE_AGENT_KEY_PATH', 'options.key'];
    const missing = hasOptionsSeam ? `${envName} / ${optionName}` : envName;
    return misconfigured(`${missing} is not set`);
  }
  let pem;
  try {
    pem = readFileSync(keyPath, 'utf8');
  } catch (err) {
    return misconfigured(`cannot load ${keyPath}: ${String(err?.message ?? err)}`);
  }
  // In-process signing needs a key this runtime can load and sign with (Bun before 1.4 cannot do ML-DSA).
  // `opts.signer` forces the choice for tests; unset, a failed probe selects the node child.
  let key = null;
  let alg;
  let loadError;
  try {
    key = createPrivateKey(pem);
    alg = ALG_BY_KEY_TYPE[key.asymmetricKeyType];
    // An undefined type is a runtime that cannot name the key, so the probe sends it to the node
    // child; a named type outside the table loads fine and then 401s every request.
    if (alg === undefined && key.asymmetricKeyType !== undefined) {
      return misconfigured(
        `${keyPath} is a ${key.asymmetricKeyType} key; agent tokens need an ML-DSA-65 or EdDSA key`
      );
    }
    if (opts.signer !== 'node') {
      cryptoSign(null, Buffer.alloc(1), key);
      // A runtime that signs but cannot name the key would emit a header without alg.
      if (alg === undefined) throw new Error('this runtime reports no type for the key');
    }
  } catch (err) {
    loadError = err;
  }
  const useNode =
    opts.signer === 'node' || (opts.signer !== 'in-process' && loadError !== undefined);
  if (loadError !== undefined && !useNode) {
    return misconfigured(`cannot load ${keyPath}: ${String(loadError?.message ?? loadError)}`);
  }

  // The claim is an OPT-IN, matching the substrate policy package's
  // `TokenProviderOpts` `capabilities` / `namespaces`.
  //
  // Nothing here imports it either way — this module is a standalone signer,
  // and the only imports in this file are `node:crypto` and `node:fs`. So the
  // "match" is one of INTENT, not of type: no build reads it, and the two
  // shapes are free to move apart without anything failing. Worth saying,
  // because the two side by side look like drift and are not.
  //
  // Env-driven because a hook receives env and nothing else — the V2 skin's
  // opts override carries kid/key identity only, not the claim.
  const capabilities =
    opts.capabilities ?? claimList(env.SUBSTRATE_AGENT_CAPABILITIES) ?? DEFAULT_CAPABILITIES;
  const ns = opts.namespaces ?? claimList(env.SYNOPTIC_AGENT_NAMESPACES) ?? DEFAULT_NAMESPACES;

  // `['*']` IS NOT A WILDCARD FOR CAPABILITIES, and it fails silently.
  // `intersectList` returns the row verbatim against a wildcard,
  // which is exactly how the `ns: ['*']` claim correctly inherits a narrowed
  // grant — so the symmetry is very inviting. It does not hold, because the two
  // gates that consume capabilities do a bare membership test with no wildcard
  // branch (`compose.ts withAuth: if (!have.includes(required))`,
  // `primitives.ts requireCapability: caps.includes(name)`). A `'*'` claim
  // against a `'*'` row resolves to the literal `['*']` and is refused
  // EVERYTHING — the zero-capability state, arrived at by the one edit most
  // likely to be made in an attempt to avoid it.
  //
  // Refused loudly rather than silently corrected: someone who wrote it wants
  // wider access, and quietly substituting the defaults would give them a
  // working token that is not the one they asked for.
  if (capabilities.includes('*')) {
    return misconfigured(
      "capabilities cannot be claimed as '*' — the capability gates do a bare `includes` with no " +
        'wildcard branch, so a wildcard claim is refused everything. ' +
        `Enumerate them instead, e.g. SUBSTRATE_AGENT_CAPABILITIES=${DEFAULT_CAPABILITIES.join(',')}`
    );
  }

  // One token per audience: substrate refuses a token whose `aud` is not the
  // origin of the server it was sent to, and refuses one with no `aud` at all.
  const cached = new Map();
  let mintFor = (aud) => mint(kid, key, alg, ns, capabilities, aud);
  if (useNode) {
    const nodePath = env.SUBSTRATE_NODE_PATH || 'node';
    // A runtime that cannot name the key's type is one that cannot load ML-DSA, so that is the alg.
    const nodeAlg = alg ?? 'ML-DSA-65';
    mintFor = (aud) => {
      const k = JSON.stringify([nodePath, keyPath, kid, ns, capabilities, aud]);
      const hit = nodeTokens.get(k);
      if (hit !== undefined && hit.exp - REFRESH_SKEW > Math.floor(Date.now() / 1000)) return hit;
      const fresh = mintViaNode(nodePath, keyPath, nodeAlg, kid, ns, capabilities, aud);
      nodeTokens.set(k, fresh);
      return fresh;
    };
    // Mint once now so a broken child surfaces as `warning`, not as a silent anonymous read later.
    let defaultAud = null;
    try {
      defaultAud = audienceOf(env.SUBSTRATE_URL);
    } catch {
      /* no usable default audience: a probe audience still exercises the child, and is discarded */
    }
    try {
      const first = mintFor(defaultAud ?? PROBE_AUDIENCE);
      if (defaultAud !== null) cached.set(defaultAud, first);
    } catch (err) {
      const inProcess =
        loadError === undefined ? '' : ` (in-process: ${String(loadError?.message ?? loadError)})`;
      return misconfigured(
        `cannot sign with ${keyPath}${inProcess}: ${String(err?.message ?? err)}`
      );
    }
  }
  return {
    /** @param {string|URL|Request} [url] The request URL; its origin is the token's `aud`. */
    getAuthHeader: (url = env.SUBSTRATE_URL) => {
      const aud = audienceOf(url);
      const now = Math.floor(Date.now() / 1000);
      let entry = cached.get(aud);
      if (entry === undefined || entry.exp - REFRESH_SKEW <= now) {
        try {
          entry = mintFor(aud);
        } catch {
          return null; // a failed refresh is anonymous, never a throw
        }
        cached.set(aud, entry);
      }
      return `Bearer ${entry.jwt}`;
    },
    warning: null,
    /** What this identity CLAIMS — the request, never the grant. See `probeWhoami` for the grant. */
    claim: { ns, capabilities }
  };
}

/**
 * Wrap a fetch implementation so every request carries the agent JWT when one
 * is available. The single seam for the whole hook — every HTTP helper takes
 * an injectable fetchImpl, so signing needs no per-call-site changes.
 */
export function makeSignedFetch(getAuthHeader, fetchImpl = substrateFetch) {
  return (url, init = {}) => {
    const header = getAuthHeader(url);
    if (header === null) return fetchImpl(url, init);
    // A followed redirect would carry the token to wherever it points.
    return fetchImpl(url, {
      ...init,
      redirect: 'error',
      headers: { ...init.headers, authorization: header }
    });
  };
}
