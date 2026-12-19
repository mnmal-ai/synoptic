# A read-only view of Todos for a board

A service that shows Todos on a board needs to read them, and nothing else. Access is granted per
namespace, so a key that can read `cortext` can also read memories, decisions and session logs. The
`cortext-board` namespace gives such a service the Todos alone.

## Set it up

1. List the projects to show in `cortext.config.json`, then restart the server:

   ```json
   { "boardProjects": ["alpha", "beta"] }
   ```

   Without `boardProjects` the namespace does not exist. With it, no namespace of yours may be named
   `cortext-board`.

2. Give the service a key for that namespace alone, with read only:

   ```bash
   substrate-admin register board-reader@board.example.net --pubkey board-reader.pub \
     --ns cortext-board --caps read
   ```

**Titles are free text.** The key reads the title of every Todo in the listed projects, so list only
projects whose titles the service may see. A Todo with no project is never shown.

## What it answers

One type, `cortext-board/Todo`. It has no mutations, and it refuses a read without a key even when
`auth.reads` is `"open"`.

| Field | Value |
|---|---|
| `id`, `number` | The Todo's id and its short number |
| `title`, `area`, `priority`, `status`, `resolution`, `project` | As on the Todo |
| `owner` | The owner's key id, or null |
| `session` | The 8 characters of its `session:` tag, or null |
| `blockedBy` | The `#` numbers in the Todo's `blockedBy`, without the text around them. A number can name something other than a Todo, such as a pull request |
| `changedAt` | When the Todo last changed |

It never carries `notes`, `body`, `revisitWhen`, the other tags or the text of `blockedBy`.

**Which Todos:** every one that is not closed, and those closed whose last change was in the last 7
days, archived or not. A Todo does not record when it was closed, so editing an old closed Todo shows
it again for 7 days.

**How to read it:** filter with `where` on `project` and `status`, each with `eq` or `in`, and page
with `limit` and `cursor`. The last changed comes first. Any other filter or order is refused, not
ignored.
