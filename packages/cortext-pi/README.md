# @mnmal-ai/cortext-pi

The Pi skin for Cortext. A [Pi](https://pi.dev) extension that:

- adds the synoptic cold-start (the rule index, the pointers, the session line and the inbox) to the system prompt as its own `cortext` section, and on later prompts a `cortext-turn` section with a one-line unread-mail summary
- continues a turn once at `agent_before_settle` when unread agent mail is waiting (not in `pi -p` print mode, which prints only the last answer)
- pushes agent mail as it arrives: steered into a turn in progress, or, with `SYNOPTIC_INBOX_WAKE=on`, a turn is started in an idle session (at most 6 an hour and 2 per thread); without wake, an idle session reads it on its next turn. With wake on, mail already waiting when a terminal session opens starts a turn, without a prompt. Mail that a turn will read is claimed for the session first. Nothing is pushed in `pi -p` print mode: the mail stays unread
- compacts into Substrate when `SYNOPTIC_PI_COMPACT=on`: the steps being compacted away are saved as a `cortext/ExecutionCheckpoint` under the session's `cortext/Task`, and Pi's summary is replaced with a pointer carrying the request and those steps

It is the [OMP skin](../cortext-omp/README.md) behind an adapter for the two places Pi differs, so that README's switches and compaction notes apply here, with `SYNOPTIC_PI_COMPACT` in place of `SYNOPTIC_OMP_COMPACT` and harness `pi` in HostInstall. `dist/extension.js` is a committed, byte-deterministic bundle with the synoptic host inlined and no runtime dependencies.

## Use

```bash
pi install npm:@mnmal-ai/cortext-pi
```

Identity and endpoint come from the env Pi is launched with. From a checkout, load the package directory instead:

```bash
SUBSTRATE_URL=https://substrate.example:3100 \
SUBSTRATE_AGENT_KEY_ID=<kid> \
SUBSTRATE_AGENT_KEY_PATH=<path to its key> \
pi -e /path/to/synoptic/packages/cortext-pi
```

Give the Pi agent its own registered key; do not reuse another harness's. A server that refuses unsigned reads gives a session without a key only a line saying the store is unavailable. Run it from inside the repo whose rows you want; the project scope is the repo root's basename.

The skin does not add the Substrate MCP server. Add it yourself, with `act` switched on:

```bash
pi mcp add substrate --env SUBSTRATE_URL=https://substrate.example:3100 --env SUBSTRATE_MCP_TOOLS=core,act -- npx -y @mnmal-ai/substrate mcp
```

The cold-start names the substrate tools only in a session whose tool list has them by name. Pi connects MCP servers in the background, so a session's first prompt waits up to 3 seconds for them.

A model with a context window under 64,000 tokens is shown only the first 1,000 and last 500 characters of a long pushed message, with the call that reads the rest.

## Not yet

The substrate conventions text, registering the MCP server from the extension, and commands and tools.
