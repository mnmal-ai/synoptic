---
name: substrate-setup
description: Configure this local Cortext Codex plugin with a Substrate endpoint and a distinct Codex signing identity, or diagnose its hooks and MCP wiring.
---

Use [the plugin installation guide](../../README.md) for the settings shape and local
installation procedure. Inspect the existing setup first; merge settings instead
of replacing unrelated configuration.

Use the operator's chosen Substrate URL and already installed Substrate MCP executable.
If either is missing, ask for it. There is no default endpoint or automatic
download. Use a distinct Codex identity, never the Claude or OpenCode kid/key.
For a new identity, use Synoptic's `provisionIdentity` plan with agent `codex`,
the repo basename, host, and the `cortext` and `recall` namespaces. Review the
generated registration steps before applying them to the operator's runtime;
do not edit a live key registry merely to diagnose setup.
New identities are ML-DSA-65 by default (`algorithm: 'ed25519'` opts out). To re-key an existing identity, call `provisionIdentity` with `rekey: true`: generate on the holder's host, the operator runs `substrate-admin rekey`, switch `SUBSTRATE_AGENT_KEY_PATH` (in `env` of `.codex/cortext.local.json`), restart, confirm the `whoami` tool in a restarted session, then delete the old key. The generate step prints the public key; save it to a file on the operator's host for `--pubkey`. **Upgrade first.** Before anything else, upgrade this host's own `@mnmal-ai/substrate` (the MCP server this skin launches) and the server to the first `@mnmal-ai/substrate` release with ML-DSA-65 support. Older versions sign an ML-DSA-65 key as EdDSA, so every MCP call (including the `whoami` the switch step relies on) gets a 401, and registering a new ML-DSA-65 identity against an older server fails. Release synoptic only after substrate. ML-DSA-65 needs Node >= 26.13.1 with OpenSSL >= 3.5.

Write machine-specific values to the gitignored `<repo>/.codex/cortext.local.json`.
Both hook and MCP processes read this file; MCP `[env]` settings alone do not
configure hooks. Keep private keys outside the repo and use absolute key and
executable paths. Never read or print private key contents.

Use the local marketplace and enable the plugin for this trusted repo. Keep
exactly one Substrate MCP connection for this identity; remove a redundant standalone
connection only as part of the user's requested setup. Restart Codex and use
`/hooks` to review and trust the three bundled hook definitions. Do not bypass
hook trust for ordinary installation. Until hooks are trusted, cold-start is
not automatic: use Substrate tools to load context explicitly.

Verify the MCP schema, effective identity, and namespaces with the connected
tools. Check `errors` and the requested frame's presence in `data`; HTTP 200
alone does not prove success. Verify startup context and prompt inbox delivery.
Only send a test peer message when the user authorizes that messaging test.
Report installation, hook trust, and live Substrate verification separately.
