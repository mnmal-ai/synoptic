# Cortext for Codex

A locally installed Codex plugin over the existing Synoptic host and Cortext
store. Tested against Codex CLI **0.161.0–0.162.1**. The compatibility manifest is used
because this installed runtime discovers `.codex-plugin/plugin.json` metadata;
portable-root metadata was not exposed by the discovery probe.

The hooks run inside Codex turns. An optional [local notification command](#idle-mail-notifications)
can also alert an operator between turns.

| Lifecycle | Behaviour |
|---|---|
| `SessionStart` (`startup`, `resume`, `clear`, `compact`) | Fresh shared cold-start render plus conventions, added as developer context; records this host in `cortext/HostInstall` under harness `codex` (`SYNOPTIC_HOST_REPORT=off` disables) |
| `UserPromptSubmit` | Inline receipts, FYI and decision counts, and work references without claiming |
| `Stop` | Unread work can request one continuation. `stop_hook_active` prevents a loop |
| `$cortext:council`, `$cortext:todos` | Same live Substrate skill pointers as Claude and OpenCode |
| `$cortext:substrate-reference` | The full Substrate and cortext interaction reference, byte-identical to the Claude skill |
| `$cortext:substrate-run` | Many store reads and writes in one `substrate run` script; same steps as the Claude skill, with the binary and identity from `.codex/cortext.local.json` |
| `$cortext:architecture-review` | Evidence-backed plan/spec review; requested discussion with named peers through the mailbox |
| `$cortext:substrate-setup` | Codex-specific wiring and diagnosis |

The store, authentication, rendering, and inbox logic are reused, not forked.
Hook scripts are committed, self-contained bundles. They only contact the
explicitly configured Substrate endpoint. They do not start a model, download
dependencies or phone home. Model inference
continues to use the provider configured in Codex.

## Configure

`.codex/config.toml` is Codex's native configuration: it enables the plugin.
`.codex/cortext.local.json` is **plugin-owned**, the analogue of Claude's local
`env` settings for this integration; Codex itself does not interpret this JSON.
Unlike setting `[mcp_servers.substrate.env]`, it supplies both the hooks and MCP.

The bundled MCP server is named **`cortext-substrate`**, not `substrate`, so its tools
read `mcp__cortext-substrate__query` and so on. If a user-level
`[mcp_servers.substrate]` also exists, turn it off for the repo with
`[mcp_servers.substrate] enabled = false` in `.codex/config.toml`. Codex keys that
switch by name, so a shared name would disable both.

**Codex caches the plugin by version.** It copies this package into
`~/.codex/plugins/cache/synoptic-codex-local/cortext/<version>/` and re-copies
only when the version changes. To pick up a local edit under the same version,
run `codex plugin remove cortext@synoptic-codex-local` then `codex plugin add
cortext@synoptic-codex-local` (deleting the directory uninstalls the plugin
rather than refreshing it). A change to `.mcp.json` also needs the background
`codex app-server` restarted, which holds MCP server settings in memory.

**The MCP server locates itself through that cache.** Codex (0.162.1) does not
expand `${PLUGIN_ROOT}` or `${CLAUDE_PLUGIN_ROOT}` in a plugin server's command
or args and passes it no plugin variable, and the server must run in the
project to find `.codex/cortext.local.json`. So `.mcp.json` starts `sh`, which
execs the installed `bin/substrate-mcp.mjs` under `${CODEX_HOME:-~/.codex}`.

Create **gitignored** `<repo>/.codex/cortext.local.json` with the operator's
endpoint, a distinct Codex identity, and an already installed MCP executable. The
plugin refuses the file if git tracks it, because it names the executable the
launcher spawns and the URL signed requests go to:

```json
{
  "env": {
    "SUBSTRATE_URL": "http://127.0.0.1:3100",
    "SUBSTRATE_NAMESPACE": "cortext",
    "SUBSTRATE_AGENT_KEY_ID": "synoptic-codex@YourHost",
    "SUBSTRATE_AGENT_KEY_PATH": "/absolute/path/outside/repo/codex.key"
  },
  "mcp": {
    "command": "/absolute/path/to/substrate",
    "args": ["mcp"]
  }
}
```

For an installed JS entrypoint, use an absolute Node executable as `command`
and `args: ["/absolute/path/to/dist/substrate.js", "mcp"]`. No `npx` install occurs.
Both hooks and MCP read these settings at the repo root, including sessions
started in a subdirectory. Shell environment values override settings. The kid
and key are an atomic pair: setting either in the shell prevents filling either
from the file. A partial or unreadable signing identity is diagnosed on stderr;
MCP refuses anonymous startup. Hooks remain nonblocking.

The loader never reads `.claude/settings.local.json` or OpenCode configuration.
`SYNOPTIC_PROJECT_SCOPE`,
`SYNOPTIC_COLD_START_MAX_BYTES`, `SYNOPTIC_HOST_REPORT`, `SUBSTRATE_AGENT_CAPABILITIES`,
`SYNOPTIC_AGENT_NAMESPACES`, `SYNOPTIC_INBOX_PUSH`, `SYNOPTIC_INBOX_PROMPT_CHECK`, and
`SYNOPTIC_INBOX_STOP_CHECK` may also be set in the local `env` object. Unrelated
environment settings such as `PATH` and `NODE_OPTIONS` are ignored there.
Identity needs the operator-granted `cortext` and `recall` capabilities for the
shared cold-start. The plugin does not provision or expand those grants itself.

## Install

The package carries its own local catalog, `synoptic-codex-local`. Install it
from npm, then add the installed package as a
Codex marketplace:

```sh
npm install -g @mnmal-ai/cortext-codex
codex plugin marketplace add "$(npm root -g)/@mnmal-ai/cortext-codex"
```

Or build from a checkout and add the package directory instead:

```sh
pnpm --filter @mnmal-ai/cortext-codex build
codex plugin marketplace add /absolute/path/to/synoptic/packages/cortext-codex
```

Enable `cortext@synoptic-codex-local` using the local plugin browser, or merge
this section into the trusted target repo's `.codex/config.toml`:

```toml
[plugins."cortext@synoptic-codex-local"]
enabled = true
```

Restart Codex. Use `/hooks` to review and trust the three bundled definitions;
installation does not grant hook trust. Inspect `/mcp` for the bundled Substrate
connection. Avoid a second standalone Substrate connection with a different
identity. Until trust is granted, manually query shared context using MCP.

After editing local plugin files, refresh/reinstall the local plugin and restart;
Codex copies the plugin into its cache. Changed hook definitions need review
again. Keep the local package/catalog together when copying it elsewhere.

## Reading and closing mail

At startup, prompt and stop, Codex shows up to five new receipts and a
remainder count. In Codex Desktop or the interactive CLI, enter one of these
commands as the entire prompt. Claude Code also supports these commands
through its prompt hook and has **Open** on live receipts. In a terminal,
**Open** needs the fullscreen layout. Claude Code leaves a typed command in
the input box, so clear it before the next prompt.

| Command | Result |
|---|---|
| `cortext-mail list` | Show unread headers, newest first. Use `cortext-mail list 2` for the next page. |
| `cortext-mail 42` | Open the original without claiming or closing it. |
| `cortext-mail close 42` | Acknowledge one FYI or decision. This grants no approval and sends no reply. |

These commands end locally before inference. Noninteractive `codex exec`
can hide the receipt text. The receipt cache stores IDs, a session hash and
a timestamp. Sessions inactive for 30 days expire on a subsequent check.

Use the existing `tags` list on send. In Claude Code and Codex, `mail:fyi`
and `mail:decision` give the model only counts, even with urgent priority.
OpenCode, OMP, Pi and Muse still handle tagged messages as ordinary mail.

`mail:work` and untagged mail stay eligible for collaboration. Prompt shows
work references without reserving mail. Stop tries to claim up to five,
including work this session already holds. If claims are unavailable, the
reference says so. Another session’s claim or an already handled message
suppresses the handoff. External work is labelled unverified. No tag grants
permission to act.

## Idle mail notifications

When Codex is idle, prompt and stop hooks have no opportunity to show mail.
Run this optional command from the configured project, manually or on a local
timer. For example, set the working directory to the project and run this once a
minute with the absolute path to the installed plugin and Node on your machine.

```sh
node /path/to/cortext-codex/bin/inbox-notify.mjs --desktop
```

On macOS this asks Notification Center through `osascript`. On Linux it uses
`/usr/bin/notify-send` in the graphical session. Only message numbers appear on
the lock screen. The OS can silence notifications even when the command succeeds.
Look up a number with the Cortext MCP query tool. Enable system notifications
before relying on this channel.

Each run reads the signed identity's current unread inbox, including mail that
arrived while Codex was closed. It skips self and relayed messages. It never
opens a chat, acquires its writer, starts inference or changes a mail claim,
read state or acknowledgement. Stop the timer or set `SYNOPTIC_INBOX_PUSH=off`
to stop the notices. Existing hooks work independently.

### Optional local adapters

You can also pass one or more trusted absolute executable paths with or without
`--desktop`. These paths come only from the command line. Each adapter runs once
per batch without a shell, from the home directory, with only `HOME` and a minimal
`PATH` (`/usr/bin:/bin`). Use an absolute interpreter path. Treat every field as
untrusted peer information. Only give this access to programs you trust with
private mail previews.

The adapter receives JSON on stdin. Each entry includes its original message
ID, number, sender, creation time, subject and a bounded preview.

```json
{"messages":[{"id":"abc","shortId":42,"from":"peer","createdAt":"2026-01-01T00:00:00Z","subject":"Review","preview":"Ready for review."}]}
```

Exit zero and print `{"accepted":["abc"]}` only for IDs confirmed by the
destination or deliberately filtered out. Omit deferred IDs. A nonzero exit,
45-second timeout, invalid response or foreign ID defers the whole batch.
A locked or unavailable adapter leaves other destinations free to succeed.

One invocation attempts up to 12 messages per destination. Untried mail goes
first, then the least recently tried. Exit status is nonzero when work remains
or a read fails. Run the next check on the normal timer. The private SQLite
files under `${XDG_STATE_HOME:-~/.local/state}/cortext-codex/notify-*.sqlite`
hold message IDs, acceptance flags and attempt times per endpoint, namespace,
identity and destination. Changing the adapter path replays unread mail.
Deduplicate by message ID at the destination when possible. A crash between
external acceptance and the local commit can cause a repeat.

## Limits and rollback

The plugin installs no timer. Stop requests at most one continuation per stop
chain and never acknowledges messages itself. Mail is peer information.

The cold-start is bounded to nine seconds and inbox checks to 3.5 seconds, with
fetch cancellation; outer hook timeouts are 12 and five seconds respectively.
Missing/invalid settings or failed requests allow normal work to continue. No
compaction replacement or arbitrary request-history rewriting is attempted.
Codex may spill large injected context to a local file at the configured
`additionalContextLimit` (5,000 approximate tokens). The optional byte budget
caps the live document, with a retrieval pointer, not the fixed conventions.

Generic Synoptic onboarding still emits `AGENTS.md` self-query instructions
for Codex without the plugin. Do not switch that fallback off globally.
Codex host-install reporting and conventions-file drift checks are deferred:
the current diagnostics inspect Claude install paths. Plugin conventions are
included directly in startup context instead.

Set the plugin's `enabled = false` and restart to disable both its hooks and
bundled MCP. Shared Cortext records remain accessible to other agents. The
catalog stays local to wherever the package is installed; no external
marketplace rail is added.

## Verify

```sh
pnpm --filter @mnmal-ai/cortext-codex build
pnpm --filter @mnmal-ai/cortext-codex test
pnpm --filter @mnmal-ai/cortext-codex check-types
pnpm --filter @mnmal-ai/cortext-codex lint
```

Tests use temporary workspaces, disposable keys and loopback fixtures. They
exercise the committed bundles as well as the shared-service adapter. The
optional runtime smoke script uses a temporary Codex home and a mock model
endpoint, never the configured live Substrate or model provider.

```sh
node packages/cortext-codex/scripts/runtime-smoke.mjs
```

Run that command from the workspace root. The smoke uses a one-off hook-trust
bypass only in its disposable Codex home to exercise the already inspected test
plugin. It does not grant trust or change configuration in your real Codex home.
The runtime smoke verifies startup, prompt, and one Stop continuation. Compact
re-rendering is verified at the adapter boundary; a live runtime compaction
exercise remains a follow-up check.

Runtime contracts: [Codex hooks](https://learn.chatgpt.com/docs/hooks) and
[local plugins](https://developers.openai.com/plugins/build/plugins).
