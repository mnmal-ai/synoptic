/**
 * The board namespace: a read-only view of the listed projects' Todos, for a service that shows
 * them on a board.
 *
 * Registered under the literal name `cortext-board` (whatever the coordinator namespace is called)
 * and only when `boardProjects` is configured. It holds no rows and has no mutations. A key granted
 * this namespace alone cannot read the coordinator namespace, which holds memories, decisions and
 * session logs.
 */

import type {
  Dataset,
  NamespaceDefinition,
  ReadResult,
  ResolverArgs,
  Row,
  WhereClause
} from '@mnmal-ai/substrate/sdk';
import {
  and,
  denyAll,
  field,
  or,
  ResolverFrameError,
  requireIdentity
} from '@mnmal-ai/substrate/sdk';
import {
  TODO_LIFECYCLE_VOCAB,
  TODO_PRIORITY_VOCAB,
  TODO_RESOLUTION_VOCAB
} from './kernel/index.js';
import type { RelayRuntime } from './relay/runtime.js';

export const BOARD_NAMESPACE = 'cortext-board';
/** How long a closed Todo stays on the board after its last change. */
const CLOSED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

const SUPPORTED =
  "cortext-board/Todo takes 'where' on project (eq, in) and status (eq, in), 'limit' and 'cursor'";

function refuse(what: string): never {
  throw new ResolverFrameError('unsupported_board_read', `${what} is not supported: ${SUPPORTED}`);
}

/**
 * The caller's filters as clauses to add to the board's own. The engine applies none of a computed
 * type's params, so one this does not know is refused: ignoring it would return rows it excludes.
 */
function callerFilters(params: Record<string, unknown>): WhereClause[] {
  const { where, orderBy, limit: _limit, cursor: _cursor, ...rest } = params;
  for (const [name, value] of Object.entries(rest)) if (value !== undefined) refuse(`'${name}'`);
  // The engine adds the type's own order where the caller names none.
  const order = (orderBy ?? []) as Array<Record<string, unknown>>;
  if (order.some((o) => Object.keys(o).length !== 1 || o.changedAt !== 'desc')) {
    refuse('that order');
  }
  return Object.entries((where ?? {}) as Record<string, object>).map(([name, predicate]) => {
    if (name !== 'project' && name !== 'status') refuse(`a filter on '${name}'`);
    for (const op of Object.keys(predicate)) {
      if (op !== 'eq' && op !== 'in') refuse(`'${op}' on '${name}'`);
    }
    return { [name]: predicate };
  });
}

/** The kids of the identities that own these Todos, by identity id. */
async function ownerKids(ds: Dataset, todos: Row[]): Promise<Map<unknown, string>> {
  const ids = [...new Set(todos.map((t) => t.owner).filter((o) => typeof o === 'string'))];
  if (ids.length === 0) return new Map();
  const { rows } = await ds.read('AgentIdentity', {
    where: { id: { in: ids } },
    limit: ids.length
  });
  return new Map(rows.map((r) => [r.id, String(r.kid)]));
}

function boardRow(t: Row, kids: Map<unknown, string>): Row {
  const tags = Array.isArray(t.tags) ? t.tags : [];
  const session = tags.map((tag) => /^session:([A-Za-z0-9]{8})$/.exec(String(tag))?.[1]);
  // `blockedBy` is prose that can name people and places, so only its item numbers leave.
  const blockers = String(t.blockedBy ?? '').matchAll(/#(\d+)/g);
  return {
    id: t.id,
    number: t.shortId,
    title: t.title,
    area: t.area,
    priority: t.priority,
    status: t.status,
    resolution: t.resolution ?? null,
    project: t.project,
    owner: kids.get(t.owner) ?? null,
    session: session.find((s) => s !== undefined) ?? null,
    blockedBy: [...new Set([...blockers].map((m) => Number(m[1])))],
    changedAt: t._metadata?.updatedAt
  } as Row;
}

/** `rt.mailNamespace` is the coordinator namespace, which holds the Todos as well as the mail. */
export function buildBoardNamespace(
  rt: Pick<RelayRuntime, 'engine' | 'mailNamespace' | 'now'>,
  projects: readonly string[]
): NamespaceDefinition {
  const readTodos = async (args: ResolverArgs): Promise<ReadResult> => {
    const params = args.params ?? {};
    const filters = callerFilters(params);
    const ds = rt.engine?.datasetFor(rt.mailNamespace);
    if (ds === undefined) {
      throw new ResolverFrameError('board_not_ready', 'the server has not finished starting');
    }
    const since = new Date(rt.now().getTime() - CLOSED_SHOWN_MS).toISOString();
    const page = await ds.read('Todo', {
      where: {
        AND: [
          { project: { in: [...projects] } },
          // A Todo records no closing date, so its last change stands in for one.
          { OR: [{ status: { neq: 'closed' } }, { updatedAt: { gte: since } }] },
          ...filters
        ]
      },
      orderBy: [{ updatedAt: 'desc' }],
      ...(params.limit !== undefined ? { limit: params.limit as number } : {}),
      ...(params.cursor !== undefined ? { cursor: params.cursor as string } : {})
    });
    const kids = await ownerKids(ds, page.rows);
    return { ...page, rows: page.rows.map((t) => boardRow(t, kids)) };
  };

  return {
    namespace: BOARD_NAMESPACE,
    install(ctx) {
      // Identity is required whatever `cfg.auth` says: the listed titles are not for anonymous reads.
      const requireCaller = or(
        requireIdentity(),
        denyAll('the board namespace requires an authenticated identity')
      );
      ctx.registry.register('Todo', {
        kind: 'type',
        fields: {
          id: field.string(),
          number: field.number(),
          title: field.string(),
          area: field.string(),
          priority: field.enum(TODO_PRIORITY_VOCAB),
          status: field.enum(TODO_LIFECYCLE_VOCAB),
          resolution: field.enum(TODO_RESOLUTION_VOCAB, { nullable: true }),
          project: field.string(),
          owner: field.string({ nullable: true }),
          session: field.string({ nullable: true }),
          blockedBy: field.list(field.number()),
          changedAt: field.date()
        },
        orderedBy: { changedAt: 'desc' },
        policy:
          ctx.pluginPolicy !== undefined ? and(ctx.pluginPolicy, requireCaller) : requireCaller,
        resolver: async (_rctx, args) => readTodos(args)
      });
    }
  };
}
