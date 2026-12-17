#!/usr/bin/env node
import { execFile, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import http2 from "node:http2";

//#region ../synoptic/src/repo-root.js
/** Owner uid of `path`, or null when it does not exist. */
function ownerOf(path) {
	try {
		return statSync(path).uid;
	} catch {
		return null;
	}
}
/**
* The nearest ancestor of `start` (itself included) holding `.git`, a
* directory in a checkout or a file in a worktree. Null outside any
* repository, and never throws.
*
* The root's settings decide which server this session signs to, so a root
* is accepted only when it and its `.git` belong to the current user, the
* same rule as git's safe.directory: a `.git` planted in a shared ancestor
* such as /tmp must not be able to adopt a session. The walk stops at the
* nearest `.git` either way.
*
* @param {string} start
* @param {{ ownerOf?: (path: string) => number|null, uid?: number|null }} [io]
* @returns {string|null}
*/
function findRepoRoot(start, io = {}) {
	if (!start) return null;
	const owner = io.ownerOf ?? ownerOf;
	const uid = io.uid !== void 0 ? io.uid : process.getuid?.() ?? null;
	try {
		let dir = start;
		for (;;) {
			const gitOwner = owner(join(dir, ".git"));
			if (gitOwner !== null) {
				if (uid === null) return dir;
				return gitOwner === uid && owner(dir) === uid ? dir : null;
			}
			const parent = dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	} catch {
		return null;
	}
}

//#endregion
//#region src/config.js
const CONFIG_PATH = ".codex/cortext.local.json";
const IDENTITY_KEYS = ["SUBSTRATE_AGENT_KEY_ID", "SUBSTRATE_AGENT_KEY_PATH"];
const LOCAL_KEYS = /* @__PURE__ */ new Set([
	"SUBSTRATE_URL",
	"SUBSTRATE_NAMESPACE",
	...IDENTITY_KEYS,
	"SUBSTRATE_AGENT_CAPABILITIES",
	"SYNOPTIC_AGENT_NAMESPACES",
	"SYNOPTIC_PROJECT_SCOPE",
	"SYNOPTIC_COLD_START_MAX_BYTES",
	"SYNOPTIC_HOST_REPORT",
	"SYNOPTIC_INBOX_PUSH",
	"SYNOPTIC_INBOX_STOP_CHECK",
	"SYNOPTIC_INBOX_PROMPT_CHECK"
]);
/**
* Whether git tracks `rel` in the repo at `cwd`, matched case-insensitively
* so a `.Codex/` variant on a case-insensitive filesystem counts. `null` when
* git could not answer.
*/
function gitTracks(cwd, rel) {
	const r = spawnSync("git", [
		"-C",
		cwd,
		"ls-files",
		"-z",
		"--",
		`:(icase)${dirname(rel)}`
	], {
		encoding: "utf8",
		timeout: 2e3
	});
	if (r.error || r.status !== 0) return null;
	const want = rel.toLowerCase();
	return r.stdout.split("\0").some((p) => p.toLowerCase() === want);
}
function refuse(message) {
	return Object.assign(new Error(message), { code: "TRACKED" });
}
/**
* One settings source for hooks and MCP. Never read another harness's identity.
*
* The file names the executable the MCP launcher spawns and the URL signed
* requests go to, so it must be machine-local: a copy committed to a repo
* would let any checkout choose both. Refused: a symlinked `.codex` or file
* (a link can reach a tracked path git does not report under this name), a
* file git tracks, and, inside a repo, any case where git cannot say.
*/
function loadConfig(startDir, processEnv = process.env, readFile = readFileSync, isTracked = gitTracks) {
	const repo = findRepoRoot(startDir);
	const cwd = repo ?? startDir;
	const path = join(cwd, CONFIG_PATH);
	let config = {};
	try {
		if (!lstatSync(dirname(path)).isDirectory()) throw refuse(`${dirname(CONFIG_PATH)} must be a directory, not a link`);
		if (!lstatSync(path).isFile()) throw refuse(`${CONFIG_PATH} must be a regular file, not a link`);
		if (repo !== null) {
			const tracked = isTracked(cwd, CONFIG_PATH);
			if (tracked === null) throw refuse(`could not confirm with git that ${CONFIG_PATH} is untracked`);
			if (tracked) throw refuse(`${CONFIG_PATH} is tracked by git; it must stay untracked (git rm --cached it)`);
		}
		config = JSON.parse(readFile(path, "utf8"));
		if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
		if (config.env !== void 0 && (!config.env || typeof config.env !== "object" || Array.isArray(config.env))) throw new Error();
	} catch (error) {
		if (error.code === "TRACKED") throw error;
		if (error.code !== "ENOENT") throw new Error("Invalid .codex/cortext.local.json settings");
	}
	const env = { ...processEnv };
	const processIdentity = IDENTITY_KEYS.some((key) => processEnv[key] !== void 0);
	for (const [key, value] of Object.entries(config.env ?? {})) {
		if (!LOCAL_KEYS.has(key)) continue;
		if (typeof value !== "string") throw new Error(`Cortext setting ${key} must be a string`);
		if (processIdentity && IDENTITY_KEYS.includes(key)) continue;
		if (env[key] === void 0) env[key] = value;
	}
	if (env.SUBSTRATE_AGENT_KEY_PATH && !isAbsolute(env.SUBSTRATE_AGENT_KEY_PATH)) throw new Error("SUBSTRATE_AGENT_KEY_PATH must be an absolute file path");
	return {
		cwd,
		env,
		mcp: config.mcp ?? null
	};
}

//#endregion
//#region ../../node_modules/.pnpm/@mnmal-ai+substrate@1.3.1/node_modules/@mnmal-ai/substrate/dist/src-bc7cef7e.js
/**
* A fetch-shaped function over `node:http2`: the transport seam's HTTP/2
* adapter for Node and Bun (Todo #1850, Decision #625).
*
* One `ClientHttp2Session` per origin, opened on first use and shared by every
* request to it; concurrent first calls share the pending connect. A session is
* dropped on GOAWAY, close or error, and the next request opens a new one. An
* idle session is unref'd, so a short-lived process exits without `close()`.
* `http:` origins use HTTP/2 with prior knowledge (h2c); `https:` origins verify
* the server against `ca`, or the process's default trust (which includes
* NODE_EXTRA_CA_CERTS). Certificate checks are never turned off.
*
* Imports node builtins only.
*/
const DEFAULT_CONNECT_TIMEOUT_MS = 1e4;
/** Request headers HTTP/2 forbids (RFC 9113 §8.2.2); fetch callers may still set them. */
const CONNECTION_HEADERS = /* @__PURE__ */ new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"upgrade",
	"proxy-connection",
	"host"
]);
function abortError(signal) {
	const reason = signal.reason;
	if (reason instanceof Error && reason.name === "AbortError") return reason;
	return new DOMException("This operation was aborted", "AbortError");
}
function toHeaderRecord(init) {
	const out = {};
	new Headers(init).forEach((value, name) => {
		if (!CONNECTION_HEADERS.has(name)) out[name] = value;
	});
	return out;
}
function toBodyBytes(body) {
	if (body === void 0 || body === null) return void 0;
	if (typeof body === "string" || body instanceof Uint8Array) return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	throw new TypeError("createH2Fetch: only string, ArrayBuffer and typed-array bodies are supported");
}
function createH2Fetch(opts = {}) {
	const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	const pool = /* @__PURE__ */ new Map();
	/** Every session opened, connected or not, so close() can end them all. */
	const sessions = /* @__PURE__ */ new Set();
	function connect(origin) {
		const existing = pool.get(origin);
		if (existing !== void 0) return existing;
		const pending = new Promise((resolve, reject) => {
			const session = http2.connect(origin, origin.startsWith("https:") && opts.ca !== void 0 ? { ca: opts.ca } : {});
			sessions.add(session);
			session.once("close", () => sessions.delete(session));
			const pooled = {
				session,
				holds: 0
			};
			let connected = false;
			const drop = () => {
				if (pool.get(origin) === pending) pool.delete(origin);
			};
			const fail = (err) => {
				clearTimeout(timer);
				drop();
				if (!connected) reject(err);
			};
			const timer = setTimeout(() => {
				session.destroy();
				fail(/* @__PURE__ */ new Error(`connect to ${origin} timed out after ${connectTimeoutMs} ms`));
			}, connectTimeoutMs);
			timer.unref();
			session.once("connect", () => {
				clearTimeout(timer);
				connected = true;
				session.unref();
				resolve(pooled);
			});
			session.on("error", fail);
			session.on("goaway", drop);
			session.on("close", () => fail(/* @__PURE__ */ new Error(`connection to ${origin} closed before it opened`)));
		});
		pending.catch(() => {});
		pool.set(origin, pending);
		return pending;
	}
	/** Forget `pooled` if it is still the origin's session, so the next request opens a new one. */
	function forget(origin, pooled) {
		const current = pool.get(origin);
		if (current === void 0) return;
		current.then((p) => {
			if (p === pooled && pool.get(origin) === current) pool.delete(origin);
		}, () => {});
	}
	const fetchH2 = async (input, init = {}) => {
		const signal = init.signal ?? void 0;
		if (signal?.aborted) throw abortError(signal);
		const url = new URL(input);
		const body = toBodyBytes(init.body);
		const headers = {
			...toHeaderRecord(init.headers),
			":method": (init.method ?? "GET").toUpperCase(),
			":path": `${url.pathname}${url.search}`
		};
		for (let attempt = 0;; attempt++) {
			const pooled = await untilAborted(connect(url.origin), signal);
			const outcome = await send(pooled, headers, body, init, signal);
			if (outcome.kind === "response") return outcome.response;
			forget(url.origin, pooled);
			if (outcome.kind === "retry" && attempt === 0) continue;
			throw outcome.error;
		}
	};
	return Object.assign(fetchH2, { async close() {
		pool.clear();
		await Promise.all([...sessions].map((session) => {
			if (session.connecting) {
				session.destroy();
				return;
			}
			return session.closed ? void 0 : new Promise((r) => session.close(() => r()));
		}));
	} });
}
/** Keep the session ref'd while anyone waits on it; an idle or unread one lets the process exit. */
function hold(p) {
	if (p.holds++ === 0) p.session.ref();
}
function release(p) {
	if (--p.holds === 0 && !p.session.destroyed) p.session.unref();
}
function untilAborted(p, signal) {
	if (signal === void 0) return p;
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		p.then((v) => {
			signal.removeEventListener("abort", onAbort);
			resolve(v);
		}, (e) => {
			signal.removeEventListener("abort", onAbort);
			reject(e);
		});
	});
}
const RETRYABLE_CODES = /* @__PURE__ */ new Set(["ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_INVALID_SESSION"]);
function send(pooled, headers, body, init, signal) {
	return new Promise((resolve) => {
		let stream;
		try {
			stream = pooled.session.request(headers, { endStream: body === void 0 });
		} catch (err) {
			const code = err.code;
			resolve({
				kind: code !== void 0 && RETRYABLE_CODES.has(code) ? "retry" : "error",
				error: err
			});
			return;
		}
		hold(pooled);
		let settled = false;
		const settle = (o) => {
			if (settled) return;
			settled = true;
			release(pooled);
			resolve(o);
		};
		const onAbort = () => {
			stream.close(http2.constants.NGHTTP2_CANCEL);
			settle({
				kind: "error",
				error: abortError(signal)
			});
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		stream.once("close", () => {
			signal?.removeEventListener("abort", onAbort);
			const refused = stream.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
			settle({
				kind: refused ? "retry" : "error",
				error: /* @__PURE__ */ new Error(`stream closed before a response (code ${stream.rstCode})`)
			});
		});
		stream.once("error", (err) => settle({
			kind: "error",
			error: err
		}));
		stream.once("response", (h) => {
			const status = Number(h[":status"]);
			const responseHeaders = new Headers();
			for (const [name, value] of Object.entries(h)) {
				if (name.startsWith(":") || value === void 0) continue;
				for (const v of Array.isArray(value) ? value : [String(value)]) responseHeaders.append(name, v);
			}
			if (status >= 300 && status < 400 && responseHeaders.has("location") && init.redirect !== "manual") {
				stream.close(http2.constants.NGHTTP2_CANCEL);
				settle({
					kind: "error",
					error: /* @__PURE__ */ new TypeError(`redirect refused: ${status} to ${responseHeaders.get("location")}`)
				});
				return;
			}
			const nullBody = status === 204 || status === 205 || status === 304 || headers[":method"] === "HEAD";
			let response;
			try {
				response = new Response(nullBody ? null : webBody(stream, pooled, signal), {
					status,
					headers: responseHeaders
				});
			} catch (err) {
				stream.close(http2.constants.NGHTTP2_CANCEL);
				settle({
					kind: "error",
					error: err
				});
				return;
			}
			if (nullBody) stream.resume();
			settle({
				kind: "response",
				response
			});
		});
		if (body !== void 0) stream.end(body);
	});
}
/**
* The response body as a web stream with backpressure. The session stays ref'd
* only while the reader is waiting for data, so a body nobody reads lets the
* process exit. An unread body still holds its HTTP/2 stream open until the
* server finishes it: read or cancel every body. Cancelling resets the stream.
* Built by hand rather than with `Readable.toWeb`, which aborts h2 bodies early under Bun.
*/
function webBody(stream, pooled, signal) {
	let done = false;
	let holding = false;
	const setHold = (on) => {
		if (on === holding) return;
		holding = on;
		if (on) hold(pooled);
		else release(pooled);
	};
	const finish = () => {
		done = true;
		setHold(false);
	};
	return new ReadableStream({
		start(controller) {
			stream.on("data", (chunk) => {
				if (done) return;
				controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
				if ((controller.desiredSize ?? 1) <= 0) {
					stream.pause();
					setHold(false);
				}
			});
			stream.once("end", () => {
				if (done) return;
				finish();
				if (signal?.aborted) controller.error(abortError(signal));
				else controller.close();
			});
			stream.once("error", (err) => {
				if (done) return;
				finish();
				controller.error(signal?.aborted ? abortError(signal) : err);
			});
			stream.once("close", () => {
				if (done) return;
				finish();
				controller.error(signal?.aborted ? abortError(signal) : /* @__PURE__ */ new Error(`stream closed before its end (code ${stream.rstCode})`));
			});
		},
		pull() {
			if (done) return;
			setHold(true);
			stream.resume();
		},
		cancel() {
			finish();
			stream.close(http2.constants.NGHTTP2_CANCEL);
		}
	});
}
/**
* The default behind `substrateFetch` in Node and Bun: one process-wide HTTP/2
* session pool, opened on first use. Browser builds swap in
* `platform-fetch.browser.ts`.
*/
let pool;
const platformFetch = (input, init) => {
	pool ??= createH2Fetch();
	return pool(input, init);
};
let current = platformFetch;
const substrateFetch = (input, init) => current(input, init);

//#endregion
//#region ../synoptic/src/agent-auth.js
const TTL_SECONDS = 3600;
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
const DEFAULT_CAPABILITIES = ["read", "mutate"];
const DEFAULT_NAMESPACES = ["*"];
/**
* Parse a comma-separated env override into a claim list.
* Returns `null` for unset/blank, so an empty string cannot silently mint a
* zero-capability token — which is the exact failure this whole area is about.
*/
function claimList(raw) {
	if (typeof raw !== "string") return null;
	const items = raw.split(",").map((x) => x.trim()).filter((x) => x !== "");
	return items.length === 0 ? null : items;
}
function b64url(buf) {
	return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const ALG_BY_KEY_TYPE = {
	ed25519: "EdDSA",
	"ml-dsa-65": "ML-DSA-65"
};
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
const SIGNER_TIMEOUT_MS = 1e4;
const PROBE_AUDIENCE = "http://localhost";
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/**
* Mint through a `node` child. Returns `{ jwt, exp }`, or throws an Error saying what failed:
* a missing binary, a non-zero exit with the child's stderr, or stdout that is not a JWT.
*/
function mintViaNode(nodePath, keyPath, alg, kid, ns, capabilities, aud) {
	const r = spawnSync(nodePath, [
		"--input-type=module",
		"-e",
		SIGNER_JS
	], {
		input: JSON.stringify({
			keyPath,
			kid,
			ns,
			capabilities,
			aud
		}),
		encoding: "utf8",
		timeout: SIGNER_TIMEOUT_MS
	});
	if (r.error?.code === "ETIMEDOUT") throw new Error(`signer child ${nodePath} timed out after ${SIGNER_TIMEOUT_MS / 1e3} s`);
	if (r.error && !(r.error.code === "EPIPE" && (r.status !== null || r.signal !== null))) throw new Error(`cannot run node at ${nodePath} (${r.error.code ?? r.error.message}); set SUBSTRATE_NODE_PATH to a node binary with ML-DSA support`);
	if (r.status !== 0) {
		const how = r.status === null ? `was killed by ${r.signal}` : `failed with status ${r.status}`;
		throw new Error(`signer child ${nodePath} ${how}: ${String(r.stderr ?? "").trim().slice(0, 300)} (ML-DSA-65 needs a node with OpenSSL >= 3.5; set SUBSTRATE_NODE_PATH)`);
	}
	let out;
	try {
		out = JSON.parse(r.stdout);
		const header = JSON.parse(Buffer.from(out.jwt.split(".")[0], "base64url").toString("utf8"));
		if (!JWT_SHAPE.test(out.jwt) || header.alg !== alg || !Number.isFinite(out.exp)) throw new Error();
	} catch {
		throw new Error(`signer child ${nodePath} wrote something other than a ${alg} JWT`);
	}
	return {
		jwt: out.jwt,
		exp: out.exp
	};
}
const nodeTokens = /* @__PURE__ */ new Map();
function mint(kid, key, alg, ns, capabilities, aud) {
	const now = Math.floor(Date.now() / 1e3);
	const exp = now + TTL_SECONDS;
	const signingInput = `${b64url(Buffer.from(JSON.stringify({
		alg,
		typ: "JWT",
		kid
	}), "utf8"))}.${b64url(Buffer.from(JSON.stringify({
		sub: kid,
		aud,
		iat: now,
		exp,
		ns,
		capabilities
	}), "utf8"))}`;
	return {
		jwt: `${signingInput}.${b64url(sign(null, Buffer.from(signingInput, "utf8"), key))}`,
		exp
	};
}
const LOOPBACK = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;
/**
* The origin a token for `url` names as its `aud`. Throws rather than mint a
* token without one, or one bound for plain http to a non-loopback host, where
* the network can read it. Same rule as substrate-client's `tokenAudience`.
*/
function audienceOf(url) {
	const raw = typeof url === "object" && url !== null && "url" in url ? url.url : url;
	let parsed;
	try {
		parsed = new URL(String(raw));
	} catch {
		throw new Error(`cannot mint an agent token without an audience: '${raw}' is not a URL`);
	}
	if (parsed.protocol === "https:" || parsed.protocol === "http:" && LOOPBACK.test(parsed.hostname)) return parsed.origin;
	throw new Error(`refusing to send an agent token to ${parsed.origin}: use https, or plain http only to a loopback host`);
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
function createAgentAuth(env, opts) {
	const hasOptionsSeam = opts !== void 0;
	opts ??= {};
	const optionsIdentity = opts.kid !== void 0 && opts.kid !== null && opts.kid !== "" || opts.key !== void 0 && opts.key !== null && opts.key !== "";
	const keyPath = optionsIdentity ? opts.key : env.SUBSTRATE_AGENT_KEY_PATH;
	const kid = optionsIdentity ? opts.kid : env.SUBSTRATE_AGENT_KEY_ID;
	const hasKey = typeof keyPath === "string" && keyPath !== "";
	const hasKid = typeof kid === "string" && kid !== "";
	if (!hasKey && !hasKid) return {
		getAuthHeader: () => null,
		warning: null,
		claim: null
	};
	if (!hasKey || !hasKid) {
		const [envName, optionName] = hasKey ? ["SUBSTRATE_AGENT_KEY_ID", "options.kid"] : ["SUBSTRATE_AGENT_KEY_PATH", "options.key"];
		return misconfigured(`${hasOptionsSeam ? `${envName} / ${optionName}` : envName} is not set`);
	}
	let pem;
	try {
		pem = readFileSync(keyPath, "utf8");
	} catch (err) {
		return misconfigured(`cannot load ${keyPath}: ${String(err?.message ?? err)}`);
	}
	let key = null;
	let alg;
	let loadError;
	try {
		key = createPrivateKey(pem);
		alg = ALG_BY_KEY_TYPE[key.asymmetricKeyType];
		if (alg === void 0 && key.asymmetricKeyType !== void 0) return misconfigured(`${keyPath} is a ${key.asymmetricKeyType} key; agent tokens need an ML-DSA-65 or EdDSA key`);
		if (opts.signer !== "node") {
			sign(null, Buffer.alloc(1), key);
			if (alg === void 0) throw new Error("this runtime reports no type for the key");
		}
	} catch (err) {
		loadError = err;
	}
	const useNode = opts.signer === "node" || opts.signer !== "in-process" && loadError !== void 0;
	if (loadError !== void 0 && !useNode) return misconfigured(`cannot load ${keyPath}: ${String(loadError?.message ?? loadError)}`);
	const capabilities = opts.capabilities ?? claimList(env.SUBSTRATE_AGENT_CAPABILITIES) ?? DEFAULT_CAPABILITIES;
	const ns = opts.namespaces ?? claimList(env.SYNOPTIC_AGENT_NAMESPACES) ?? DEFAULT_NAMESPACES;
	if (capabilities.includes("*")) return misconfigured(`capabilities cannot be claimed as '*' — the capability gates do a bare \`includes\` with no wildcard branch, so a wildcard claim is refused everything. Enumerate them instead, e.g. SUBSTRATE_AGENT_CAPABILITIES=${DEFAULT_CAPABILITIES.join(",")}`);
	const cached = /* @__PURE__ */ new Map();
	let mintFor = (aud) => mint(kid, key, alg, ns, capabilities, aud);
	if (useNode) {
		const nodePath = env.SUBSTRATE_NODE_PATH || "node";
		const nodeAlg = alg ?? "ML-DSA-65";
		mintFor = (aud) => {
			const k = JSON.stringify([
				nodePath,
				keyPath,
				kid,
				ns,
				capabilities,
				aud
			]);
			const hit = nodeTokens.get(k);
			if (hit !== void 0 && hit.exp - REFRESH_SKEW > Math.floor(Date.now() / 1e3)) return hit;
			const fresh = mintViaNode(nodePath, keyPath, nodeAlg, kid, ns, capabilities, aud);
			nodeTokens.set(k, fresh);
			return fresh;
		};
		let defaultAud = null;
		try {
			defaultAud = audienceOf(env.SUBSTRATE_URL);
		} catch {}
		try {
			const first = mintFor(defaultAud ?? PROBE_AUDIENCE);
			if (defaultAud !== null) cached.set(defaultAud, first);
		} catch (err) {
			return misconfigured(`cannot sign with ${keyPath}${loadError === void 0 ? "" : ` (in-process: ${String(loadError?.message ?? loadError)})`}: ${String(err?.message ?? err)}`);
		}
	}
	return {
		/** @param {string|URL|Request} [url] The request URL; its origin is the token's `aud`. */
		getAuthHeader: (url = env.SUBSTRATE_URL) => {
			const aud = audienceOf(url);
			const now = Math.floor(Date.now() / 1e3);
			let entry = cached.get(aud);
			if (entry === void 0 || entry.exp - REFRESH_SKEW <= now) {
				try {
					entry = mintFor(aud);
				} catch {
					return null;
				}
				cached.set(aud, entry);
			}
			return `Bearer ${entry.jwt}`;
		},
		warning: null,
		/** What this identity CLAIMS — the request, never the grant. See `probeWhoami` for the grant. */
		claim: {
			ns,
			capabilities
		}
	};
}
/**
* Wrap a fetch implementation so every request carries the agent JWT when one
* is available. The single seam for the whole hook — every HTTP helper takes
* an injectable fetchImpl, so signing needs no per-call-site changes.
*/
function makeSignedFetch(getAuthHeader, fetchImpl = substrateFetch) {
	return (url, init = {}) => {
		const header = getAuthHeader(url);
		if (header === null) return fetchImpl(url, init);
		return fetchImpl(url, {
			...init,
			redirect: "error",
			headers: {
				...init.headers,
				authorization: header
			}
		});
	};
}

//#endregion
//#region ../synoptic/src/inbox-push.js
/**
* Fields a relayed message adds to an AgentMessage row. Projected on every inbox read: a server that
* does not know them answers null for them (an undeclared projection is a `_diagnostics` note, not a
* refusal), which reads as a local message.
*/
const MAIL_FIELDS_RELAY = ["remoteFrom", "viaDomain"];
/** Peer-supplied strings are cut to this many characters; the receiving server caps them too. */
const PEER_TEXT_MAX = 256;
const UNKNOWN_REMOTE = "unknown remote sender";
/** Cut to `max` UTF-16 units without leaving half of a surrogate pair. */
function cutText(text, max) {
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 55296 && last <= 56319 && text.length > cut.length ? cut.slice(0, -1) : cut;
}
const cutPeerText = (text) => cutText(text, PEER_TEXT_MAX);
/**
* A substrate AgentMessage row (with `_metadata`) as a flat message. For mail relayed from another
* server `from` is the sender's kid as that server named it, and `external` says which server
* relayed it; `external.relayKid` is the peer's relay key (what `createdBy` holds), for display and
* logs only, never the sender. Relayed mail with no usable `remoteFrom` is from 'unknown remote sender'.
*/
function fromRow(row) {
	const signer = row._metadata?.createdBy?.id ?? "unknown sender";
	const domain = typeof row.viaDomain === "string" && row.viaDomain.trim() !== "" ? cutPeerText(row.viaDomain.trim()) : null;
	const named = typeof row.remoteFrom === "string" && row.remoteFrom.trim() !== "" ? cutPeerText(row.remoteFrom) : null;
	return {
		id: row.id,
		shortId: row.shortId,
		subject: row.subject,
		body: row.body ?? null,
		inReplyTo: row.inReplyTo ?? null,
		tags: row.tags ?? null,
		from: domain === null ? signer : named ?? UNKNOWN_REMOTE,
		external: domain === null ? null : {
			domain,
			relayKid: signer
		},
		instance: typeof row.instance === "string" && row.instance !== "" ? row.instance : null,
		createdAt: typeof row._metadata?.createdAt === "string" ? row._metadata.createdAt : "",
		claimedBy: typeof row.claimedBy === "string" && row.claimedBy !== "" ? row.claimedBy : null,
		claimedAt: typeof row.claimedAt === "string" ? row.claimedAt : null
	};
}
const URGENT_TAG = "priority:urgent";
const asciiLower = (v) => v.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
/**
* Mail from another server is held (not pushed mid-turn, no wake) unless `externalPushFrom` lifts it.
* An entry is a peer domain (lifts all mail that peer relays) or `<domain>/<kid>` (lifts that sender
* only when that domain relayed it). A bare kid matches nothing: a sender name is only the relaying
* server's claim. Entries match whole values, trimmed, with ASCII-only lower-casing; the placeholder
* sender never matches a kid entry. `m` is a fromRow result.
*/
function isHeld(m, externalPushFrom) {
	if (m.external === null) return false;
	const domain = asciiLower(m.external.domain);
	const pair = m.from === UNKNOWN_REMOTE ? null : `${domain}/${asciiLower(m.from)}`;
	return !externalPushFrom.some((e) => {
		const entry = asciiLower(e);
		return entry === domain || pair !== null && entry === pair;
	});
}
/** A substrate row as the watcher's `message` event (spec §4.2 contract). */
function toWatchMessage(row, { kid, urgentFrom, externalPushFrom = [] }) {
	const m = fromRow(row);
	const tagged = Array.isArray(m.tags) && m.tags.includes(URGENT_TAG);
	return {
		type: "message",
		...m,
		fromSelf: m.external === null && m.from === kid,
		held: isHeld(m, externalPushFrom),
		urgent: tagged && m.external === null && urgentFrom.includes(m.from)
	};
}
/** Replace CR, LF, and other line/paragraph separators with spaces to prevent header injection. */
function sanitizeText(text) {
	if (!text) return text;
	const str = String(text);
	let result = "";
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		result += code <= 31 || code === 127 || code === 133 || code === 8232 || code === 8233 ? " " : str[i];
	}
	return result;
}

//#endregion
//#region ../synoptic/src/projection-audit.js
/**
* Residue for one response: fields substrate reported as undeclared that the call
* site did not say to expect.
*
* @param {unknown} envelope Parsed /substrate/v1/query response.
* @param {ReadonlyArray<string>} expectUnknown Field names this call site
*   knowingly projects on types that may not declare them.
* @returns {Array<{ key: string, fields: Array<string> }>}
*/
function unexpectedProjections(envelope, expectUnknown = []) {
	const diagnostics = envelope !== null && typeof envelope === "object" ? envelope._diagnostics : null;
	if (diagnostics === null || diagnostics === void 0 || typeof diagnostics !== "object") return [];
	const expected = new Set(expectUnknown);
	const out = [];
	for (const [key, entry] of Object.entries(diagnostics)) {
		const unknown = entry?.unknownProjectionFields;
		if (!Array.isArray(unknown)) continue;
		const residue = unknown.filter((f) => !expected.has(f));
		if (residue.length > 0) out.push({
			key,
			fields: residue
		});
	}
	return out;
}
/**
* Frame keys the request asked for that the response did not answer.
*
* @param {Record<string, unknown>} payload The query frame that was sent.
* @param {unknown} envelope The parsed response.
* @returns {Array<string>}
*/
function unansweredFrames(payload, envelope) {
	if (payload === null || typeof payload !== "object") return [];
	const data = envelope !== null && typeof envelope === "object" ? envelope.data ?? null : null;
	const answered = data !== null && typeof data === "object" ? new Set(Object.keys(data)) : /* @__PURE__ */ new Set();
	return Object.keys(payload).filter((k) => !answered.has(k));
}
/**
* The envelope's `errors`, normalised to `{ key, code, message }`.
*
* `path[0]` is the frame key for a frame-scoped rejection; an error without one
* is envelope-level and reported under '(request)'.
*
* @param {unknown} envelope
* @returns {Array<{ key: string, code: string, message: string }>}
*/
function frameErrors(envelope) {
	const errs = envelope !== null && typeof envelope === "object" ? envelope.errors : null;
	if (!Array.isArray(errs)) return [];
	return errs.map((e) => ({
		key: typeof e?.path?.[0] === "string" ? e.path[0] : "(request)",
		code: typeof e?.code === "string" ? e.code : "error",
		message: typeof e?.message === "string" ? e.message : String(e)
	}));
}

//#endregion
//#region ../synoptic/src/substrate-http.js
const DEFAULT_TIMEOUT_MS = 3e3;
function withTimeout(timeoutMs) {
	const ctl = new AbortController();
	const t = setTimeout(() => ctl.abort(), timeoutMs);
	return {
		signal: ctl.signal,
		done: () => clearTimeout(t)
	};
}
/**
* POST /substrate/v1/query. Returns the `data` map. Throws on non-2xx / network / timeout.
*
* The return shape deliberately ignores the server's `_diagnostics` sidecar.
* Handing it back
* alongside `data` would churn every caller and, worse, let the projection and
* the statement of what it expects drift apart in different files. Instead the
* call site declares `expectUnknown` right beside its `fields` block, and only
* the residue reaches `onUnexpectedProjection`. See projection-audit.js for why
* the residue — not the raw diagnostic — is the unit of alarm.
*
* `onDiagnostics` is the raw escape hatch, for callers that need the per-type
* unknown sets to do their own cross-type comparison.
*
* `onPagination` receives the server's per-frame `_pagination` map
* (`{ [key]: { hasMore, nextCursor } }`, `{}` when absent). A caller whose
* answer depends on completeness pages on `nextCursor` until `hasMore` is false.
*/
async function substrateQuery(substrateUrl, payload, opts = {}) {
	const { fetchImpl = substrateFetch, timeoutMs = DEFAULT_TIMEOUT_MS, expectUnknown = [], onUnexpectedProjection = null, onDiagnostics = null, onFrameFailure = null, onPagination = null } = opts;
	const { signal, done } = withTimeout(timeoutMs);
	try {
		const res = await fetchImpl(`${substrateUrl}/substrate/v1/query`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			signal
		});
		if (!res.ok) throw new Error(`substrate/query ${res.status}`);
		const json = await res.json();
		try {
			if (onFrameFailure !== null) {
				for (const e of frameErrors(json)) onFrameFailure(e.key, `${e.code}: ${e.message}`);
				for (const key of unansweredFrames(payload, json)) onFrameFailure(key, "requested but absent from `data`, with no error given");
			}
			if (onDiagnostics !== null) onDiagnostics(json?._diagnostics ?? null);
			if (onUnexpectedProjection !== null) {
				const residue = unexpectedProjections(json, expectUnknown);
				if (residue.length > 0) onUnexpectedProjection(residue);
			}
		} catch {}
		if (onPagination !== null) onPagination(json._pagination ?? {});
		return json.data ?? {};
	} finally {
		done();
	}
}

//#endregion
//#region ../synoptic/src/inbox.js
/**
* The session kid's AgentIdentity row id, or null (no kid, or no row).
*/
async function resolveIdentityId({ substrateUrl, namespace = "cortext", agentKid, fetchImpl = substrateFetch }) {
	if (!agentKid) return null;
	return ((await substrateQuery(substrateUrl, { [`${namespace}/AgentIdentity`]: {
		params: {
			where: { kid: { eq: agentKid } },
			limit: 1
		},
		fields: { id: true }
	} }, { fetchImpl }))[`${namespace}/AgentIdentity`] ?? [])[0]?.id ?? null;
}

//#endregion
//#region src/inbox-notify.js
function excerpt(value, length) {
	const text = sanitizeText(String(value ?? "")).trim();
	const head = Array.from(text.slice(0, 2 * length)).slice(0, length).join("");
	return head.length < text.length ? `${head}…` : head;
}
async function pendingMail(env, fetchImpl) {
	const substrateUrl = env.SUBSTRATE_URL;
	const namespace = env.SUBSTRATE_NAMESPACE ?? "cortext";
	const agentKid = env.SUBSTRATE_AGENT_KEY_ID;
	const recipient = await resolveIdentityId({
		substrateUrl,
		namespace,
		agentKid,
		fetchImpl
	});
	if (!recipient) throw new Error("Unknown inbox identity");
	const key = `${namespace}/AgentMessage`;
	const messages = /* @__PURE__ */ new Map();
	const cursors = /* @__PURE__ */ new Set();
	let cursor;
	do {
		let page;
		const data = await substrateQuery(substrateUrl, { [key]: {
			params: {
				where: {
					recipient: { eq: recipient },
					status: { eq: "unread" },
					archived: { eq: false }
				},
				orderBy: [{ shortId: "desc" }],
				limit: 100,
				...cursor ? { cursor } : {}
			},
			fields: {
				id: true,
				shortId: true,
				subject: true,
				body: true,
				_metadata: true,
				...Object.fromEntries(MAIL_FIELDS_RELAY.map((field) => [field, true]))
			}
		} }, {
			fetchImpl,
			onPagination: (pages) => page = pages[key]
		});
		if (!Array.isArray(data[key])) throw new Error("Missing inbox response");
		for (const row of data[key]) {
			const m = toWatchMessage(row, {
				kid: agentKid,
				urgentFrom: []
			});
			if (m.held || m.fromSelf) continue;
			if (typeof m.id !== "string" || !m.id || !Number.isSafeInteger(m.shortId)) throw new Error("Invalid inbox message");
			messages.set(m.id, {
				id: m.id,
				shortId: m.shortId,
				from: excerpt(m.from, 256),
				createdAt: m.createdAt,
				subject: excerpt(m.subject, 160),
				preview: excerpt(m.body, 320)
			});
		}
		if (!page?.hasMore) break;
		cursor = page.nextCursor;
		if (!cursor || cursors.has(cursor)) throw new Error("Invalid inbox cursor");
		cursors.add(cursor);
	} while (cursor);
	return [...messages.values()];
}
async function desktopNotice(messages, platform = process.platform, run = promisify(execFile)) {
	const text = `Unread agent mail ${messages.map(({ shortId }) => {
		if (!Number.isSafeInteger(shortId)) throw new Error("Invalid mail number");
		return `#${shortId}`;
	}).join(", ")}`;
	const options = {
		timeout: 1e4,
		killSignal: "SIGKILL"
	};
	if (platform === "darwin") await run("/usr/bin/osascript", ["-e", `display notification "${text}" with title "Cortext"`], options);
	else if (platform === "linux") await run("/usr/bin/notify-send", ["Cortext", text], options);
	else throw new Error("Use an absolute notifier path on this platform");
	return messages.map((m) => m.id);
}
function invoke(path, messages) {
	if (path === "--desktop") return desktopNotice(messages);
	return new Promise((resolve, reject) => {
		const child = execFile(path, [], {
			timeout: 45e3,
			killSignal: "SIGKILL",
			maxBuffer: 16384,
			cwd: homedir(),
			env: {
				HOME: homedir(),
				PATH: "/usr/bin:/bin"
			}
		}, (error, stdout) => {
			if (error) return reject(error);
			try {
				resolve(JSON.parse(stdout).accepted);
			} catch (err) {
				reject(err);
			}
		});
		child.stdin.on("error", reject);
		child.stdin.end(JSON.stringify({ messages }));
	});
}
async function deliverOnce(file, path, messages, send = invoke) {
	const db = new DatabaseSync(file);
	try {
		db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS notices (id TEXT PRIMARY KEY, accepted INTEGER, attempted INTEGER)`);
		const find = db.prepare("SELECT accepted, attempted FROM notices WHERE id = ?");
		const pending = messages.map((message) => ({
			message,
			last: find.get(message.id)
		})).filter(({ last }) => !last?.accepted).sort((a, b) => (a.last?.attempted ?? 0) - (b.last?.attempted ?? 0));
		const batch = pending.slice(0, 12).map(({ message }) => message);
		if (!batch.length) return {
			accepted: 0,
			deferred: 0
		};
		let accepted = [];
		try {
			const ids = await send(path, batch);
			if (Array.isArray(ids) && ids.every((id) => batch.some((m) => m.id === id))) accepted = [...new Set(ids)];
		} catch {}
		const save = db.prepare("INSERT OR REPLACE INTO notices VALUES (?, ?, ?)");
		const now = Date.now();
		for (const m of batch) save.run(m.id, Number(accepted.includes(m.id)), now);
		db.exec("COMMIT");
		return {
			accepted: accepted.length,
			deferred: pending.length - accepted.length
		};
	} finally {
		db.close();
	}
}
async function notify(env, paths) {
	if (!paths.length || paths.some((path) => path !== "--desktop" && !isAbsolute(path))) throw new Error("Supply absolute notifier paths");
	if (env.SYNOPTIC_INBOX_PUSH === "off") return [];
	const auth = createAgentAuth(env, { capabilities: ["read"] });
	if (auth.warning || !env.SUBSTRATE_AGENT_KEY_ID || !env.SUBSTRATE_URL) throw new Error("A configured signing identity and endpoint are required");
	const messages = await pendingMail(env, makeSignedFetch(auth.getAuthHeader));
	const state = process.env.XDG_STATE_HOME;
	const dir = join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "cortext-codex");
	mkdirSync(dir, {
		recursive: true,
		mode: 448
	});
	const mailbox = [
		new URL(env.SUBSTRATE_URL).href.replace(/\/+$/, ""),
		env.SUBSTRATE_NAMESPACE ?? "cortext",
		env.SUBSTRATE_AGENT_KEY_ID
	];
	return Promise.allSettled([...new Set(paths)].map((path) => {
		const key = createHash("sha256").update(JSON.stringify([...mailbox, path])).digest("hex");
		return deliverOnce(join(dir, `notify-${key}.sqlite`), path, messages);
	}));
}

//#endregion
//#region src/notify-entry.js
process.umask(63);
const paths = process.argv.slice(2);
if (!paths.length || paths.includes("--help")) {
	console.log("Usage: node bin/inbox-notify.mjs [--desktop] [/absolute/notifier ...]");
	if (!paths.length) process.exitCode = 1;
} else try {
	const results = await notify(loadConfig(process.cwd()).env, paths);
	for (const [i, result] of results.entries()) {
		const label = `Cortext notifier ${i + 1}`;
		if (result.status === "rejected") {
			console.error(`${label} unavailable or already running.`);
			process.exitCode = 1;
		} else {
			const { accepted, deferred } = result.value;
			if (accepted || deferred) console.log(`${label} accepted ${accepted}, deferred ${deferred}.`);
			if (deferred) process.exitCode = 1;
		}
	}
} catch {
	console.error("Cortext notification failed. Check the settings, signing identity and inbox.");
	process.exitCode = 1;
}

//#endregion
export {  };