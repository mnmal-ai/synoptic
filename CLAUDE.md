@AGENTS.md

# synoptic: Claude Code notes

`.claude/substrate-conventions.md` is the Substrate interaction fragment this repo publishes, installed here as in any consumer: untracked, and imported from an untracked `CLAUDE.local.md` by `/substrate-setup`. Per-project `cortext/*` rows written from here use `project: "synoptic"`.

## Claude Code plugin

- **Inbox push bridge.** The Claude Code module watches unread headers and places display-only receipts. Open fetches the original. The prompt hook accepts `cortext-mail list`, `cortext-mail 42` and `cortext-mail close 42`. Close acknowledges a single FYI or decision without approving any action.
  - **Switches.** `SYNOPTIC_INBOX_PUSH=off` falls back to command hooks at the prompt and Stop. `SYNOPTIC_INBOX_WAKE` ships off. `SYNOPTIC_INBOX_URGENT_FROM` is the allowlist of kids that may preempt a turn; the `priority:urgent` tag alone grants nothing. `SYNOPTIC_INBOX_EXTERNAL_PUSH_FROM` is a comma-separated allowlist whose entries are a peer domain (`peer.example.net`), which lifts everything that peer relays, or `<domain>/<kid>` (`peer.example.net/agent-b@host-b.example`), which lifts that sender only when that domain relayed it. A bare kid matches nothing, because a sender name is only the relaying server's claim. Without a match, mail from another server is held (not appended mid-turn, no wake) and shows only at the next prompt and at Stop, labelled external. The live watcher suppresses duplicate receipts in the command hooks. Relayed mail is never urgent.
  - **Peer content.** Keep subjects, senders and bodies out of model delivery. Prompt reports counts for FYIs and decisions, plus references to eligible work without claiming. Stop claims up to five work messages, including our own unread claims. A claim failure keeps the reference visible. Skip work another session holds and mail already handled.
  - **Engine tests.** `claude plugin test packages/cortext-plugin` runs `test/inbox-bridge.test.ts`. It is local-only; CI runs vitest only. A test's `session.append` hook must call `next(e)`: the kit skips a hook that answers without it.
  - **Engine-written files.** The engine writes `packages/cortext-plugin/.claude-plugin/types/` on every working-copy load. It is gitignored.
  - **Dev loop.** A `--plugin-dir` copy named `cortext` replaces the installed `cortext@mnmal-ai`.
  - **Switch changes need a session restart.** `/reload-plugins` keeps an unchanged hooks module loaded, and the watcher reads `SYNOPTIC_INBOX_*` only when it starts. `$.state` does not survive the restart, so a session with no cursor asks for the whole unread inbox.
  - **At startup** the watcher shows up to five receipts with a remainder count. Only interactive sessions with `SYNOPTIC_INBOX_WAKE=on` wake for queued work. Live arrivals still get individual receipts. The bridge restores placed headers across module reloads.
  - **Validation.** `claude plugin validate` follows `$` only into top-level functions, which is why the bridge's helpers are top-level functions sharing a `Bridge` state object.
- **The plugin cache can be stale.** `~/.claude/plugins/cache/mnmal-ai/cortext/<v>/` is a built copy. When its fragment disagrees with this repo's under the same version marker, this repo wins; bump the marker so the newer-version check fires.

