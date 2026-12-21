/**
 * claimTodo and releaseTodo: one session takes a Todo before working on it.
 *
 * Sessions in one repo share a kid, so a claim is keyed on the `instance` each reports, as on a
 * mail claim. Exactly one concurrent claim wins; the rest are refused `already_claimed` with the
 * holder. A claim older than TODO_CLAIM_TTL_MS may be taken by another instance, and the holder
 * claiming again renews it. Only these two mutations check the claim: `updateTodo` and the close
 * action write as before, so the claim coordinates writers that cooperate and stops none that does
 * not.
 */

import type {
  Dataset,
  FieldDef,
  NamespaceInstallContext,
  RequestContext,
  ResolverArgs,
  Row,
  TypedResolver
} from '@mnmal-ai/substrate/sdk';
import {
  field,
  ResolverFrameError,
  resolveEntityRow,
  resolveIdentity
} from '@mnmal-ai/substrate/sdk';

const TYPE = 'Todo';

/** How long a Todo claim holds before another instance may take it. */
export const TODO_CLAIM_TTL_MS = 24 * 60 * 60_000;

const PARAMS: Record<string, FieldDef> = { id: field.string(), instance: field.string() };

const SESSION_TAG = /^session:/;

/** `tags` without `session:` tags, which named a holder before claims were stored. */
export function withoutSessionTags(tags: unknown): string[] | null {
  if (!Array.isArray(tags)) return null;
  return tags.filter((t) => !SESSION_TAG.test(String(t))).map(String);
}

function since(row: Row): number {
  const at = row.claimedAt;
  return at instanceof Date ? at.getTime() : Date.parse(String(at));
}

/** The instance holding `row` at `now`, or null when it is unclaimed or the claim has lapsed. */
export function claimHolder(row: Row, now: Date): string | null {
  const by = row.claimedBy;
  if (typeof by !== 'string' || by === '') return null;
  return now.getTime() - since(row) < TODO_CLAIM_TTL_MS ? by : null;
}

/** The claim as stored, for a compare-and-set: a Date compares by instant, a string by spelling. */
function claimMatch(row: Row): Record<string, unknown> {
  return {
    claimedBy: row.claimedBy ?? null,
    claimedAt: row.claimedAt == null ? null : new Date(since(row)),
    status: row.status
  };
}

function readParams(name: string, args: ResolverArgs): { id: string | number; instance: string } {
  const params = args.params ?? {};
  for (const key of Object.keys(params)) {
    if (!(key in PARAMS)) {
      throw new ResolverFrameError(
        'unknown_param',
        `${name}: unknown param '${key}'. Allowed: id, instance.`,
        { field: key }
      );
    }
  }
  const id = params.id;
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw new ResolverFrameError('missing_id', `${name}: params.id is required`, { field: 'id' });
  }
  const instance = params.instance;
  if (typeof instance !== 'string' || instance.length === 0) {
    throw new ResolverFrameError(
      'missing_instance',
      `${name}: params.instance is required (the session or process, e.g. 'session:1a2b3c4d')`,
      { field: 'instance' }
    );
  }
  return { id, instance };
}

/**
 * Compare-and-set `change(current)` onto the Todo, re-reading and retrying when another write
 * landed between the read and the write. `change` throws to refuse, or returns null to write
 * nothing and answer the row as it is.
 */
async function casTodo(
  name: string,
  ds: Dataset,
  ctx: RequestContext,
  args: ResolverArgs,
  id: string | number,
  change: (current: Row) => Record<string, unknown> | null
): Promise<Row | null> {
  const actor = resolveIdentity(ctx);
  let current = await resolveEntityRow(ds, TYPE, id);
  for (let attempt = 0; attempt < 3 && current !== null; attempt++) {
    const updates = change(current);
    if (updates === null) return current;
    const { matched, row } = await ds.conditionalUpdate(
      TYPE,
      current.id as string,
      claimMatch(current),
      updates,
      actor,
      ctx.now
    );
    if (matched && row !== null) {
      args.onWrite?.({ ns: ds.namespace, type: TYPE, id: row.id, operation: 'update', row });
      return row;
    }
    current = await resolveEntityRow(ds, TYPE, current.id as string);
  }
  if (current === null) return null;
  throw new ResolverFrameError(
    'conflict',
    `${name}: the Todo kept changing while it was being written; retry`,
    { id: current.id }
  );
}

function claimResolver(installCtx: NamespaceInstallContext): TypedResolver<Row | null> {
  const name = 'claimTodo';
  return async (ctx, args) => {
    const { id, instance } = readParams(name, args);
    return casTodo(name, args.dataset ?? installCtx.dataset, ctx, args, id, (current) => {
      if (current.status === 'closed') {
        throw new ResolverFrameError(
          'already_closed',
          `${name}: Todo #${String(current.shortId)} is closed; there is nothing to take`,
          { id: current.id }
        );
      }
      const holder = claimHolder(current, ctx.now);
      if (holder !== null && holder !== instance) {
        const at = since(current);
        throw new ResolverFrameError(
          'already_claimed',
          `${name}: already claimed by '${holder}' at ${new Date(at).toISOString()}; do not work on it. The claim lapses at ${new Date(at + TODO_CLAIM_TTL_MS).toISOString()}`,
          {
            id: current.id,
            claimedBy: holder,
            claimedAt: new Date(at).toISOString(),
            claimableAt: new Date(at + TODO_CLAIM_TTL_MS).toISOString()
          }
        );
      }
      return {
        claimedBy: instance,
        claimedAt: ctx.now,
        status: 'in_progress',
        tags: withoutSessionTags(current.tags)
      };
    });
  };
}

function releaseResolver(installCtx: NamespaceInstallContext): TypedResolver<Row | null> {
  const name = 'releaseTodo';
  return async (ctx, args) => {
    const { id, instance } = readParams(name, args);
    return casTodo(name, args.dataset ?? installCtx.dataset, ctx, args, id, (current) => {
      if (current.claimedBy == null) return null;
      const holder = claimHolder(current, ctx.now);
      if (holder !== null && holder !== instance) {
        throw new ResolverFrameError(
          'not_holder',
          `${name}: '${holder}' holds Todo #${String(current.shortId)}, not '${instance}'`,
          { id: current.id, claimedBy: holder }
        );
      }
      // Only work this claim started goes back: a status set meanwhile stays.
      return { claimedBy: null, ...(current.status === 'in_progress' ? { status: 'open' } : {}) };
    });
  };
}

/** Register claimTodo and releaseTodo with updateTodo's policy, fields and return shape. */
export function installTodoClaim(ctx: NamespaceInstallContext): void {
  const update = ctx.registry.get('updateTodo');
  if (update === undefined) throw new Error('cortext: autoCRUD did not register updateTodo');
  for (const [name, resolver] of [
    ['claimTodo', claimResolver(ctx)],
    ['releaseTodo', releaseResolver(ctx)]
  ] as const) {
    ctx.registry.register(name, {
      resolver,
      kind: 'mutation',
      verb: 'update',
      params: PARAMS,
      ...(update.returns !== undefined ? { returns: update.returns } : {}),
      ...(update.fields !== undefined ? { fields: update.fields } : {}),
      ...(update.policy !== undefined ? { policy: update.policy } : {})
    });
  }
}
