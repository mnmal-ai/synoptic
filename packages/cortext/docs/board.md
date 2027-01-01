# A view of Todos for a board

A service that shows Todos on a board needs to read them, and maybe to change them, and nothing
else. Access is granted per namespace, so a key that can read `cortext` can also read memories,
decisions and session logs. The `cortext-board` namespace gives such a service the Todos alone.

## Set it up

1. List the projects to show in `cortext.config.json`, then restart the server:

   ```json
   { "boardProjects": ["alpha", "beta"] }
   ```

   Without `boardProjects` the namespace does not exist. With it, no namespace of yours may be named
   `cortext-board`. A cortext older than 2.11.0 refuses the key, so remove it before you roll back.

2. Give the service a key for that namespace alone. With `read` it can only read:

   ```bash
   substrate-admin register board-reader@board.example.net --pubkey board-reader.pub \
     --ns cortext-board --caps read
   ```

   Grant `read,mutate` instead to let it change Todos (see [Actions](#actions)).

**Titles are free text.** The key reads the title of every Todo in the listed projects, so list only
projects whose titles the service may see. A Todo with no project is never shown.

## What it answers

One type, `cortext-board/Todo`. It refuses a read without a key even when `auth.reads` is `"open"`.

| Field | Value |
|---|---|
| `id`, `number` | The Todo's id and its short number |
| `title`, `area`, `priority`, `status`, `resolution`, `project` | As on the Todo |
| `owner` | The owner's key id, or null |
| `session` | Who holds the Todo: a claim made in the last 24 hours (`claimTodo`), without a leading `session:`; otherwise the 8 characters of a `session:` tag; otherwise null |
| `blockedBy` | The `#` numbers in the Todo's `blockedBy`, without the text around them. A number can name something other than a Todo, such as a pull request |
| `changedAt` | When the Todo last changed |
| `boardNotes` | The notes people added with `addTodoNote`, the newest 20, oldest first: a list of `{ at, by, text }`, where `at` is the UTC minute (`2026-12-18T12:00Z`) |
| `boardNotesOmitted` | How many older notes `boardNotes` leaves out, or 0 |

It never carries the rest of `notes`, `body`, `revisitWhen`, the other tags or the text of
`blockedBy`.

**`boardNotes` is read from `notes`.** It takes every line of the form
`<UTC minute>Z <by> via the board: note: <text>`. A key that may write `cortext` can write such a
line into `notes` directly, so a board note shows who the line names, not who wrote it.

**Which Todos:** every one that is not closed, and those closed whose last change was in the last 7
days, archived or not. A Todo does not record when it was closed, so editing an old closed Todo shows
it again for 7 days.

**How to read it:** filter with `where` on `project` and `status`, each with `eq` or `in`, and page
with `limit` and `cursor`. The last changed comes first. Any other filter or order is refused, not
ignored.

## Actions

A key granted `mutate` on `cortext-board` may change the listed projects' Todos with seven mutations.
Each takes `project` and `by`, and each but `createTodo` takes `number`, the Todo's short number.
Each returns the Todo as the board shows it.

| Mutation | Also takes | Does |
|---|---|---|
| `createTodo` | `title`, `area`, `priority`, `notes`? (up to 2000 characters) | Makes an open Todo in `project`. `notes` goes on the `created` line, not in `boardNotes` |
| `changeTodo` | `title`?, `priority`?, `status`? (`open`, `in_progress`, `blocked`), `area`? | Changes those. Moving a closed Todo to a live status reopens it |
| `deferTodo` | `revisitWhen` | Status `deferred`, with `revisitWhen` |
| `closeTodo` | `resolution`, `reason`? | Status `closed` with the resolution, archived |
| `giveTodo` | `to`: a key id, or null | Sets or clears the owner |
| `putBackTodo` | | Status `open`, no owner, no claim |
| `addTodoNote` | `text` (up to 2000 characters) | Adds a note, shown in `boardNotes`. It never edits the notes already there |

- **`by` names the person the service acts for.** Nothing checks it: anyone holding a key with
  `mutate` here can write any name, so grant it only to a service that states who its users are.
  A `by` that contains `via the board:` is refused (`invalid_value`), because those words end it
  on every notes line.
- **Each action adds a line to the Todo's notes**, in UTC to the minute:
  `2026-12-18T12:00Z Sam via the board: priority medium to high`. Whitespace, line breaks
  included, becomes one space, so no text starts a line of its own. A note reads
  `… via the board: note: Looks good.` A `changeTodo` to values the Todo already has writes nothing.
  The Todo's `updatedBy` is the service's key.
- **A person's action ends an agent's claim.** `closeTodo`, `deferTodo`, `putBackTodo`, a `giveTodo`
  that changes the owner and a `changeTodo` to `open` clear the claim and any `session:` tags. A
  change of title, priority or area, and a note, keep it.

**Refusals**, by code:

| Code | When |
|---|---|
| `not_on_board` | `project` is not in `boardProjects` |
| `not_found` | No Todo has that number |
| `wrong_project` | The Todo is in another project |
| `missing_by`, `missing_project`, `missing_number`, `missing_title`, `missing_area`, `missing_revisitWhen`, `missing_to`, `missing_text` | That param is absent or empty |
| `invalid_value` | A value outside its vocabulary, a param longer than 256 characters (2000 for `notes` and `text`), or no `priority` on `createTodo`, `resolution` on `closeTodo` or `to` on `giveTodo` |
| `nothing_to_change` | A `changeTodo` with none of `title`, `priority`, `status` and `area` |
| `unknown_agent` | `giveTodo` names a key id with no identity here |
| `remote_owner` | `giveTodo` names an identity on another server |
| `unknown_param` | A param the action does not take |

## Claims

Agents take a Todo with `claimTodo { id, instance }` in the coordinator namespace, or the sketch
`claim Todo #12 instance=session:1a2b3c4d`. One instance holds it at a time: another is refused
`already_claimed`, with the holder, until the claim is 24 hours old. Claiming again renews it.
A claim sets the status to `in_progress` and removes `session:` tags. `releaseTodo { id, instance }`
(`release Todo #12 instance=…`) clears it, and puts an `in_progress` Todo back to `open`. Another
instance may release only a lapsed claim (`not_holder` otherwise). A closed Todo cannot be claimed
(`already_closed`).

Only `claimTodo` checks the claim. `updateTodo` and the `close` action write as they always did.
