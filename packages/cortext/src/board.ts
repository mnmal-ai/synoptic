/**
 * The board namespace: the listed projects' Todos, for a service that shows them on a board.
 *
 * Registered under the literal name `cortext-board` (whatever the coordinator namespace is called)
 * and only when `boardProjects` is configured. It holds no rows. A key granted this namespace alone
 * cannot read the coordinator namespace, which holds memories, decisions and session logs.
 *
 * A key granted `mutate` here may also change the listed projects' Todos through seven actions:
 * createTodo, changeTodo, deferTodo, closeTodo, giveTodo, putBackTodo and addTodoNote. Each names
 * the Todo's `project` and the person it acts for (`by`), which the service states and nothing
 * here checks, and adds one line to the Todo's notes saying who changed what. A Todo's board row
 * carries only the lines addTodoNote wrote (`boardNotes`), never the rest of its notes.
 */

import type {
  Dataset,
  EdgesStore,
  FieldDef,
  NamespaceDefinition,
  ReadResult,
  RequestContext,
  ResolverArgs,
  Row,
  TypedResolver,
  WhereClause
} from '@mnmal-ai/substrate/sdk';
import {
  and,
  denyAll,
  field,
  or,
  ResolverFrameError,
  requireIdentity,
  resolveEntityRow,
  resolveIdentity
} from '@mnmal-ai/substrate/sdk';
import {
  TODO_LIFECYCLE_VOCAB,
  TODO_PRIORITY_VOCAB,
  TODO_RESOLUTION_VOCAB
} from './kernel/index.js';
import { isLocalIdentity } from './participants.js';
import { coordinatorWrite, FIELD_MAX_CHARS, onTransaction } from './relay/deliver.js';
import type { RelayRuntime } from './relay/runtime.js';
import { claimHolder, withoutSessionTags } from './todo-claim.js';

export const BOARD_NAMESPACE = 'cortext-board';
/** How long a closed Todo stays on the board after its last change. */
const CLOSED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest note text addTodoNote, or createTodo's `notes`, takes. */
const NOTE_MAX_CHARS = 2000;
/** How many of a Todo's newest board notes its row carries. */
const BOARD_NOTES_SHOWN = 20;
/** What ends `by` on every notes line the board writes. */
const BY_END = ' via the board: ';
/**
 * One board note line: `<UTC minute>Z <by> via the board: note: <text>`. `by` stops at the first
 * BY_END, which `by` can never hold, so text after it cannot pass for a note.
 */
const NOTE_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z) ((?:(?! via the board: ).)+) via the board: note: (.*)$/;

const SUPPORTED =
  "cortext-board/Todo takes 'where' on project (eq, in) and status (eq, in), 'limit' and 'cursor'";

const BOARD_FIELDS: Record<string, FieldDef> = {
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
  changedAt: field.date(),
  boardNotes: field.list(
    field.struct({ at: field.string(), by: field.string(), text: field.string() })
  ),
  boardNotesOmitted: field.number()
};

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

/** The session holding `t`: a fresh claim, else a `session:` tag from before claims were stored. */
function sessionOf(t: Row, now: Date): string | null {
  const holder = claimHolder(t, now);
  if (holder !== null) return holder.replace(/^session:/, '');
  const tags = Array.isArray(t.tags) ? t.tags : [];
  const session = tags.map((tag) => /^session:([A-Za-z0-9]{8})$/.exec(String(tag))?.[1]);
  return session.find((s) => s !== undefined) ?? null;
}

/** The note lines addTodoNote wrote into `notes`, oldest first. */
function boardNotes(notes: unknown): Array<{ at: string; by: string; text: string }> {
  if (typeof notes !== 'string') return [];
  return notes.split('\n').flatMap((line) => {
    const m = NOTE_LINE.exec(line);
    return m === null ? [] : [{ at: m[1] as string, by: m[2] as string, text: m[3] as string }];
  });
}

function boardRow(t: Row, kids: Map<unknown, string>, now: Date): Row {
  // `blockedBy` is prose that can name people and places, so only its item numbers leave.
  const blockers = String(t.blockedBy ?? '').matchAll(/#(\d+)/g);
  const notes = boardNotes(t.notes);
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
    session: sessionOf(t, now),
    blockedBy: [...new Set([...blockers].map((m) => Number(m[1])))],
    changedAt: t._metadata?.updatedAt,
    boardNotes: notes.slice(-BOARD_NOTES_SHOWN),
    boardNotesOmitted: Math.max(0, notes.length - BOARD_NOTES_SHOWN)
  } as Row;
}

type BoardRuntime = Pick<RelayRuntime, 'engine' | 'edges' | 'mailNamespace' | 'now'>;

/** What an action changes on a Todo, the words for its notes line, and whether a claim ends. */
interface Change {
  set: Record<string, unknown>;
  what: string;
  endsClaim: boolean;
}

interface UpdateAction {
  params: Record<string, FieldDef>;
  change(todo: Row, p: Record<string, unknown>, ds: Dataset): Promise<Change | null>;
}

function invalid(name: string, key: string, message: string): never {
  throw new ResolverFrameError('invalid_value', `${name}: '${key}' ${message}`, { field: key });
}

/** A non-empty string param, at most `max` characters long, trimmed. */
function text(
  name: string,
  p: Record<string, unknown>,
  key: string,
  max = FIELD_MAX_CHARS
): string {
  const v = p[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new ResolverFrameError(`missing_${key}`, `${name}: params.${key} is required`, {
      field: key
    });
  }
  if (v.length > max) invalid(name, key, `is longer than ${max} characters`);
  return v.trim();
}

function optionalText(
  name: string,
  p: Record<string, unknown>,
  key: string,
  max = FIELD_MAX_CHARS
): string | undefined {
  return p[key] === undefined || p[key] === null ? undefined : text(name, p, key, max);
}

function oneOf<T extends string>(
  name: string,
  p: Record<string, unknown>,
  key: string,
  vocab: readonly T[]
): T | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (!vocab.includes(v as T)) invalid(name, key, `must be one of ${vocab.join(', ')}`);
  return v as T;
}

/** A closed Todo made live again loses its resolution and comes out of the archive. */
const reopened = (todo: Row, status: string): Record<string, unknown> =>
  todo.status === 'closed' && status !== 'closed' ? { resolution: null, archived: false } : {};

const BOARD_STATUSES = ['open', 'in_progress', 'blocked'] as const;

const UPDATE_ACTIONS: Record<string, UpdateAction> = {
  changeTodo: {
    params: {
      title: field.string({ nullable: true }),
      priority: field.string({ nullable: true }),
      status: field.string({ nullable: true }),
      area: field.string({ nullable: true })
    },
    async change(todo, p) {
      const name = 'changeTodo';
      const next = {
        title: optionalText(name, p, 'title'),
        priority: oneOf(name, p, 'priority', TODO_PRIORITY_VOCAB),
        status: oneOf(name, p, 'status', BOARD_STATUSES),
        area: optionalText(name, p, 'area')
      };
      if (Object.values(next).every((v) => v === undefined)) {
        throw new ResolverFrameError(
          'nothing_to_change',
          `${name}: give at least one of title, priority, status and area`,
          {}
        );
      }
      const set: Record<string, unknown> = {};
      const parts: string[] = [];
      for (const [key, value] of Object.entries(next)) {
        if (value === undefined || value === todo[key]) continue;
        set[key] = value;
        parts.push(`${key} ${String(todo[key])} to ${value}`);
      }
      if (parts.length === 0) return null;
      if (next.status !== undefined) Object.assign(set, reopened(todo, next.status));
      return { set, what: parts.join('; '), endsClaim: set.status === 'open' };
    }
  },
  deferTodo: {
    params: { revisitWhen: field.string() },
    async change(todo, p) {
      const revisitWhen = text('deferTodo', p, 'revisitWhen');
      return {
        set: { status: 'deferred', revisitWhen, ...reopened(todo, 'deferred') },
        what: `deferred until ${revisitWhen}`,
        endsClaim: true
      };
    }
  },
  closeTodo: {
    params: { resolution: field.string(), reason: field.string({ nullable: true }) },
    async change(_todo, p) {
      const resolution = oneOf('closeTodo', p, 'resolution', TODO_RESOLUTION_VOCAB);
      if (resolution === undefined) invalid('closeTodo', 'resolution', 'is required');
      const reason = optionalText('closeTodo', p, 'reason');
      return {
        set: { status: 'closed', resolution, archived: true },
        what: `closed as ${resolution}${reason !== undefined ? `: ${reason}` : ''}`,
        endsClaim: true
      };
    }
  },
  giveTodo: {
    params: { to: field.string({ nullable: true }) },
    async change(todo, p, ds) {
      if (!('to' in p)) invalid('giveTodo', 'to', 'is required: a kid, or null for nobody');
      let owner: Row | null = null;
      if (p.to !== null) {
        const kid = text('giveTodo', p, 'to');
        const { rows } = await ds.read('AgentIdentity', { where: { kid: { eq: kid } }, limit: 1 });
        owner = rows[0] ?? null;
        if (owner === null) {
          throw new ResolverFrameError('unknown_agent', `giveTodo: no agent '${kid}' here`, {
            field: 'to'
          });
        }
        if (!isLocalIdentity(owner)) {
          throw new ResolverFrameError(
            'remote_owner',
            `giveTodo: '${kid}' is an identity on another server and cannot own a Todo`,
            { field: 'to' }
          );
        }
      }
      const id = owner?.id ?? null;
      return {
        set: { owner: id },
        what: owner !== null ? `given to ${String(owner.kid)}` : 'given to nobody',
        endsClaim: id !== (todo.owner ?? null)
      };
    }
  },
  putBackTodo: {
    params: {},
    async change(todo) {
      return {
        set: { status: 'open', owner: null, ...reopened(todo, 'open') },
        what: 'put back',
        endsClaim: true
      };
    }
  },
  addTodoNote: {
    params: { text: field.string() },
    async change(_todo, p) {
      const note = text('addTodoNote', p, 'text', NOTE_MAX_CHARS);
      return { set: {}, what: `note: ${note}`, endsClaim: false };
    }
  }
};

const CREATE_PARAMS: Record<string, FieldDef> = {
  title: field.string(),
  area: field.string(),
  priority: field.string(),
  notes: field.string({ nullable: true })
};

/** Builds the seven actions over the coordinator's Todos. */
function boardActions(
  rt: BoardRuntime,
  projects: readonly string[],
  boardDataset: () => Dataset
): Array<[string, 'create' | 'update', Record<string, FieldDef>, TypedResolver<Row>]> {
  const common = (name: string, args: ResolverArgs, own: Record<string, FieldDef>) => {
    const p = args.params ?? {};
    const allowed = new Set(['project', 'by', ...(name === 'createTodo' ? [] : ['number'])]);
    for (const key of Object.keys(p)) {
      if (!allowed.has(key) && !(key in own)) {
        throw new ResolverFrameError('unknown_param', `${name}: unknown param '${key}'`, {
          field: key
        });
      }
    }
    const project = text(name, p, 'project');
    if (!projects.includes(project)) {
      throw new ResolverFrameError(
        'not_on_board',
        `${name}: project '${project}' is not on the board`,
        { field: 'project' }
      );
    }
    const by = text(name, p, 'by');
    if (by.replace(/\s+/g, ' ').includes(BY_END.trim())) {
      invalid(name, 'by', `may not contain '${BY_END.trim()}'`);
    }
    return { p, project, by };
  };

  /** One notes line: when (UTC, to the minute), who, and what changed, all on one line. */
  const noteLine = (by: string, what: string) =>
    `${rt.now().toISOString().slice(0, 16)}Z ${by} via the board: ${what}`.replace(/\s+/g, ' ');
  const withLine = (notes: unknown, line: string) =>
    typeof notes === 'string' && notes !== '' ? `${notes}\n${line}` : line;

  const run = <T>(
    args: ResolverArgs,
    fn: (ds: Dataset, edges: EdgesStore) => Promise<T>
  ): Promise<T> => onTransaction(rt as RelayRuntime, args.dataset ?? boardDataset(), fn);

  const answer = async (ds: Dataset, row: Row | null): Promise<Row> => {
    if (row === null) throw new ResolverFrameError('not_found', 'the Todo is gone', {});
    return boardRow(row, await ownerKids(ds, [row]), rt.now());
  };

  const create: TypedResolver<Row> = async (ctx: RequestContext, args: ResolverArgs) => {
    const name = 'createTodo';
    const { p, project, by } = common(name, args, CREATE_PARAMS);
    const title = text(name, p, 'title');
    const area = text(name, p, 'area');
    const priority = oneOf(name, p, 'priority', TODO_PRIORITY_VOCAB);
    if (priority === undefined) invalid(name, 'priority', 'is required');
    // Folded into the `created` line, so no text of the service's starts a line of its own.
    const notes =
      typeof p.notes === 'string' && p.notes.trim() === ''
        ? undefined
        : optionalText(name, p, 'notes', NOTE_MAX_CHARS);
    return run(args, async (ds, edges) => {
      const row = await coordinatorWrite(
        rt as RelayRuntime,
        { ds, edges, ...(args.onWrite !== undefined ? { onWrite: args.onWrite } : {}) },
        resolveIdentity(ctx),
        'Todo',
        'create',
        {
          title,
          area,
          priority,
          project,
          status: 'open',
          notes: noteLine(by, notes !== undefined ? `created: ${notes}` : 'created')
        }
      );
      return answer(ds, row);
    });
  };

  const update =
    (name: string, action: UpdateAction): TypedResolver<Row> =>
    async (ctx: RequestContext, args: ResolverArgs) => {
      const { p, project, by } = common(name, args, action.params);
      const number = p.number;
      if (typeof number !== 'number' || !Number.isInteger(number)) {
        throw new ResolverFrameError('missing_number', `${name}: params.number is required`, {
          field: 'number'
        });
      }
      return run(args, async (ds, edges) => {
        let todo = await resolveEntityRow(ds, 'Todo', number);
        if (todo !== null && ds.lockForUpdate !== undefined && ds.serialTransactions !== true) {
          await ds.lockForUpdate('Todo', [todo.id as string]);
          todo = await resolveEntityRow(ds, 'Todo', todo.id as string);
        }
        if (todo === null) {
          throw new ResolverFrameError('not_found', `${name}: no Todo #${number}`, {
            field: 'number'
          });
        }
        if (todo.project !== project) {
          throw new ResolverFrameError(
            'wrong_project',
            `${name}: Todo #${number} is not in project '${project}'`,
            { field: 'project' }
          );
        }
        const change = await action.change(todo, p, ds);
        if (change === null) return answer(ds, todo);
        const set = { ...change.set };
        if (change.endsClaim) {
          set.claimedBy = null;
          if (Array.isArray(todo.tags)) set.tags = withoutSessionTags(todo.tags);
        }
        set.notes = withLine(todo.notes, noteLine(by, change.what));
        const row = await coordinatorWrite(
          rt as RelayRuntime,
          { ds, edges, ...(args.onWrite !== undefined ? { onWrite: args.onWrite } : {}) },
          resolveIdentity(ctx),
          'Todo',
          'update',
          { id: todo.id, ...set }
        );
        return answer(ds, row);
      });
    };

  return [
    ['createTodo', 'create', CREATE_PARAMS, create],
    ...Object.entries(UPDATE_ACTIONS).map(
      ([name, action]) =>
        [name, 'update', { number: field.number(), ...action.params }, update(name, action)] as [
          string,
          'update',
          Record<string, FieldDef>,
          TypedResolver<Row>
        ]
    )
  ];
}

/** `rt.mailNamespace` is the coordinator namespace, which holds the Todos as well as the mail. */
export function buildBoardNamespace(
  rt: BoardRuntime,
  projects: readonly string[]
): NamespaceDefinition {
  const readTodos = async (args: ResolverArgs): Promise<ReadResult> => {
    const params = args.params ?? {};
    const filters = callerFilters(params);
    const ds = rt.engine?.datasetFor(rt.mailNamespace);
    if (ds === undefined) {
      throw new ResolverFrameError('board_not_ready', 'the server has not finished starting');
    }
    const now = rt.now();
    const since = new Date(now.getTime() - CLOSED_SHOWN_MS).toISOString();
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
    return { ...page, rows: page.rows.map((t) => boardRow(t, kids, now)) };
  };

  return {
    namespace: BOARD_NAMESPACE,
    install(ctx) {
      // The coordinator writes need the engine's edges store, which every namespace shares.
      rt.edges ??= ctx.edges;
      // Identity is required whatever `cfg.auth` says: the listed titles are not for anonymous reads.
      const requireCaller = or(
        requireIdentity(),
        denyAll('the board namespace requires an authenticated identity')
      );
      const policy =
        ctx.pluginPolicy !== undefined ? and(ctx.pluginPolicy, requireCaller) : requireCaller;
      ctx.registry.register('Todo', {
        kind: 'type',
        fields: BOARD_FIELDS,
        orderedBy: { changedAt: 'desc' },
        policy,
        resolver: async (_rctx, args) => readTodos(args)
      });
      const common = { project: field.string(), by: field.string() };
      for (const [name, verb, params, resolver] of boardActions(rt, projects, () => ctx.dataset)) {
        ctx.registry.register(name, {
          kind: 'mutation',
          verb,
          params: { ...common, ...params },
          returns: field.struct(BOARD_FIELDS),
          fields: BOARD_FIELDS,
          policy,
          resolver
        });
      }
    }
  };
}
