// cortext — the first Synoptic capability: cross-agent COORDINATION + shared
// MEMORY over the Substrate context store (Todo/Decision/SessionLog/AgentRule/
// Memory/…). The reference implementation of the northbound capability contract.
//
// It owns the CONTENT — its namespace, its interaction conventions, and what an
// agent must load at cold-start — but knows nothing about harnesses. The host's
// projector turns this into a per-harness instruction file.
//
// `createCortext(namespace)` is the born-neutral factory: it templates the
// conventions + cold-start onto whatever coordination namespace the instance
// uses, so ONE codebase serves a `claude` instance today and a `cortext`
// instance at greenfield birth. The default `cortext` export stays on
// `claude` (the live codename) for back-compat.

import { defineCapability } from '../capability.js';

/**
 * Build the cortext capability bound to a coordination `namespace`.
 * @param {string} [namespace='cortext'] the qualified-key namespace stem.
 */
export function createCortext(namespace = 'cortext') {
  const ns = namespace;
  const CONVENTIONS = [
    '## Conventions',
    '',
    '- **`act` first**: it reads and writes the context store, one sketch per step; steps split by `;` commit together or not at all.',
    '  `create Todo title="…" project=<repo>`, `close Todo #12`, `log SessionLog summary="…" synopsis="…" closes=#12`,',
    "  `find Todo status=open project=<repo> fields=title`. `? Todo` lists a type's actions and fields; a refused sketch names the nearest valid one.",
    '- **`recall`** searches by meaning; it needs `namespace`, `query` and `type`.',
    `- **\`query\` and \`mutate\`** are for what \`act\` cannot express. Their keys are qualified, \`${ns}/Todo\` and \`${ns}/createTodo\`,`,
    '  with filters in `params.where`. Read `errors` before `data`: a refused frame is absent from `data`, not empty.',
    '- **Server-managed metadata**: never send `createdAt`, `updatedAt`, `createdBy` or `updatedBy`; read them through `_metadata`.',
    '- **Record as you go**: a Decision when one is made, a Todo when a gap surfaces, a SessionLog with a `synopsis` at each milestone.',
    '  `project` is the repo basename, or null for cross-cutting rows.',
    '- **Mail**: `find AgentMessage recipient=kid:@me status=unread archived=false fields=subject`,',
    '  `send AgentMessage to=peer@host subject="…" body="…"`, `ack AgentMessage #12` when done.',
    '  Before an action others can see, `claim AgentMessage #12 instance=session:<yours>`; refused `already_claimed` means another session has it.',
    '- The `substrate-reference` skill, where your harness has it, holds the detail: open it when the server refuses a call you expected to work.'
  ].join('\n');

  return defineCapability({
    name: 'cortext',
    // `recall` is NOT optional decoration. The cold-start projector issues
    // `recall/Hit`, `recall/boost` and `recall/fetchEmbeddings`, and a kid
    // granted only the coordination namespace does not fail loudly — it renders
    // Agent Memory through the importance x recency fallback with a
    // rejected-frames banner, while every other section looks normal: the
    // largest context block selected by the weaker ranker in every session
    // because the grant was one namespace short.
    //
    // These names are what `onboard` hands `provisionIdentity` for `--ns`, so a
    // namespace missing here becomes a namespace missing on the registered key.
    //
    // Both need `mutate`: the cold-start writes SessionLogs,
    // AnchorIntents and Memory to `${ns}`, and `recall/boost` is a mutation, so
    // a key narrowed to read on either reads cleanly and fails at its first
    // write. The authority audit checks these.
    namespaces: { [ns]: ['read', 'mutate'], recall: ['read', 'mutate'] },
    requiresIdentity: true,
    conventions: CONVENTIONS,
    coldStart: ({ project }) =>
      [
        `1. \`schema\` — discover types + mutations (the \`${ns}\` namespace).`,
        '2. Query active operational rules and APPLY them silently:',
        '   ```json',
        `   { "${ns}/AgentRule": { "params": { "where": { "active": { "eq": true } } },`,
        '     "fields": { "id": true, "rule": true, "category": true, "rationale": true } } }',
        '   ```',
        `3. Orient (≤5 lines): open Todos for \`${project}\`, recent \`${ns}/Memory\`, and`,
        '   `recall` for the task at hand.',
        `4. RESUME (cross-agent handoff) — the latest breadcrumb for \`${project}\`:`,
        '   ```json',
        `   { "${ns}/AnchorIntent": { "params": { "where": { "project": { "eq": "${project}" }, "archived": { "eq": false } }, "orderBy": [{ "createdAt": "desc" }], "limit": 1 }, "fields": { "synopsis": true, "body": true, "_metadata": true } } }`,
        '   ```',
        '   If one exists, continue from its `synopsis`/`body` — another agent may have left it.',
        `   When you pause mid-task, leave your own via \`${ns}/createAnchorIntent\` so the next agent resumes.`
      ].join('\n')
  });
}

export const cortext = createCortext('cortext');
