import { afterEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  buildPinnedRootThreadListEnrichmentScope,
  buildProjectThreadListEnrichmentScope,
  buildThreadListEnrichmentScope,
  createConnection,
  createProject,
  getOwnerUserId,
  listActiveBackgroundTaskCountsByScope,
  listLatestThreadStateEventRowsByScope,
  listQueuedThreadMessageCountsByScope,
  listThreadRowStatesByScope,
  listThreadsWithPendingInteractionState,
  migrate,
  noopNotifier,
  upsertHost,
  type DbConnection,
  type ThreadListEnrichmentScope,
} from "../src/index.js";

const connections: DbConnection[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) connection.$client.close();
});

function measureScopeQueries(kind: string, size: number): number {
  const db = createConnection(":memory:");
  connections.push(db);
  migrate(db);
  const host = upsertHost(db, noopNotifier, { name: `scope-host-${kind}` });
  const { project } = createProject(db, noopNotifier, {
    name: `scope-project-${kind}`,
    source: {
      type: "local_path",
      hostId: host.id,
      path: `/tmp/scope-${kind}`,
    },
  });
  const ownerUserId = getOwnerUserId(db);
  const insertThread = db.$client.prepare(`
    INSERT INTO threads (
      id, project_id, provider_id, status, visibility, created_by_user_id,
      latest_attention_at, created_at, updated_at, pinned_at, pin_sort_key
    ) VALUES (?, ?, 'codex', 'idle', 'visible', ?, 1, 1, 1, 1, ?)
  `);
  for (let index = 0; index < size; index += 1) {
    insertThread.run(
      `thread-${kind}-${index}`,
      project.id,
      ownerUserId,
      `pin-${index}`,
    );
  }
  const threadIds = Array.from(
    { length: size },
    (_, index) => `thread-${kind}-${index}`,
  );
  const bindings: number[] = [];
  const originalPrepare = db.$client.prepare.bind(db.$client);
  db.$client.prepare = ((source: string) => {
    const statement = originalPrepare(source);
    const methods = statement as unknown as Record<
      "all" | "get" | "run" | "iterate",
      (...params: unknown[]) => unknown
    >;
    for (const method of ["all", "get", "run", "iterate"] as const) {
      const original = methods[method].bind(statement);
      methods[method] = (...params: unknown[]) => {
        bindings.push(params.length);
        return original(...params);
      };
    }
    return statement;
  }) as typeof db.$client.prepare;
  let scope: ThreadListEnrichmentScope;
  switch (kind) {
    case "GET list":
      scope = buildThreadListEnrichmentScope(db, {
        includeHidden: true,
        limit: size,
      });
      break;
    case "search":
      scope = {
        kind: "ids",
        ids: threadIds,
      };
      break;
    case "projects":
      scope = buildProjectThreadListEnrichmentScope(db, {
        archived: false,
        projectIds: [project.id],
      });
      break;
    default:
      scope = buildPinnedRootThreadListEnrichmentScope(db);
  }
  listLatestThreadStateEventRowsByScope(db, {
    scope,
    kind: "provider-codex/goal",
  });
  listActiveBackgroundTaskCountsByScope(db, scope);
  listQueuedThreadMessageCountsByScope(db, scope);
  listThreadRowStatesByScope(db, scope);
  return bindings.reduce((sum, count) => sum + count, 0);
}

describe("thread list enrichment scopes", () => {
  it.each(["GET list", "search", "projects", "pinned roots"])(
    "keeps %s enrichment binds constant for 10 and 300 threads",
    (kind) => {
      expect(measureScopeQueries(kind, 300)).toBe(
        measureScopeQueries(kind, 10),
      );
    },
  );

  it("uses the project ID index for the JSON-backed project scope", () => {
    const db = createConnection(":memory:");
    connections.push(db);
    migrate(db);
    const host = upsertHost(db, noopNotifier, { name: "scope-plan-host" });
    const { project } = createProject(db, noopNotifier, {
      name: "scope-plan-project",
      source: {
        type: "local_path",
        hostId: host.id,
        path: "/tmp/scope-plan",
      },
    });
    const scope = buildProjectThreadListEnrichmentScope(db, {
      archived: false,
      projectIds: [project.id],
    });
    const plan = db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM (${scope.ids})`,
    );
    expect(plan.map((row) => row.detail).join("\n")).toContain(
      "threads_project_archived_deleted_idx",
    );
  });

  it("uses the thread ID index for the JSON-backed threadIds scope", () => {
    const db = createConnection(":memory:");
    connections.push(db);
    migrate(db);
    const host = upsertHost(db, noopNotifier, {
      name: "scope-thread-plan-host",
    });
    const { project } = createProject(db, noopNotifier, {
      name: "scope-thread-plan-project",
      source: {
        type: "local_path",
        hostId: host.id,
        path: "/tmp/scope-thread-plan",
      },
    });
    const ownerUserId = getOwnerUserId(db);
    db.$client
      .prepare(`
        INSERT INTO threads (
          id, project_id, provider_id, status, visibility, created_by_user_id,
          latest_attention_at, created_at, updated_at
        ) VALUES ('scope-thread-plan-id', ?, 'codex', 'idle', 'visible', ?, 1, 1, 1)
      `)
      .run(project.id, ownerUserId);
    const scope = buildThreadListEnrichmentScope(db, {
      threadIds: ["scope-thread-plan-id"],
      archived: false,
    });
    const plan = db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM (${scope.ids})`,
    );
    expect(plan.map((row) => row.detail).join("\n")).toMatch(
      /SEARCH threads USING (INDEX|INTEGER PRIMARY KEY|COVERING INDEX)/,
    );
  });

  it("keeps the selected page IDs when the scope applies limit and offset", () => {
    const db = createConnection(":memory:");
    connections.push(db);
    migrate(db);
    const host = upsertHost(db, noopNotifier, { name: "scope-page-host" });
    const { project } = createProject(db, noopNotifier, {
      name: "scope-page-project",
      source: {
        type: "local_path",
        hostId: host.id,
        path: "/tmp/scope-page",
      },
    });
    const ownerUserId = getOwnerUserId(db);
    const insertThread = db.$client.prepare(`
      INSERT INTO threads (
        id, project_id, provider_id, status, visibility, created_by_user_id,
        latest_attention_at, created_at, updated_at
      ) VALUES (?, ?, 'codex', 'idle', 'visible', ?, 1, ?, ?)
    `);
    for (let index = 0; index < 30; index += 1) {
      insertThread.run(
        `thread-page-${index}`,
        project.id,
        ownerUserId,
        index,
        index,
      );
    }
    const options = { includeHidden: true, limit: 7, offset: 5 };
    const pageIds = listThreadsWithPendingInteractionState(db, options).map(
      (thread) => thread.id,
    );
    const scope = buildThreadListEnrichmentScope(db, options);
    const scopeIds = db
      .all<{ id: string }>(sql`SELECT scoped.id FROM (${scope.ids}) AS scoped`)
      .map((row) => row.id);
    expect(scopeIds).toEqual(pageIds);
  });
});
