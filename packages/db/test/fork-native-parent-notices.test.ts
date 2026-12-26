import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createConnection,
  createProject,
  createThread,
  getOwnerUserId,
  listNativeParentNotices,
  noopNotifier,
  upsertHost,
} from "../src/index.js";
import { ensureNativeParentNoticeTables } from "../src/fork-native-parent-notices.js";
import { createMigratedConnection } from "../src/testing.js";

describe("native parent notice table", () => {
  it("gains the new columns on an existing table and keeps its rows", () => {
    const db = createMigratedConnection();
    const host = upsertHost(db, noopNotifier, {
      name: "h",
      type: "persistent",
    });
    const { project } = createProject(db, noopNotifier, {
      name: "p",
      source: { type: "local_path", hostId: host.id, path: "/tmp/p" },
    });
    const parent = createThread(db, noopNotifier, {
      projectId: project.id,
      providerId: "claude-code",
      createdByUserId: getOwnerUserId(db),
    });
    db.$client.exec(`
      DROP TABLE fork_native_parent_notices;
      CREATE TABLE fork_native_parent_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        child_thread_ids TEXT NOT NULL,
        blocked_since INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
    db.$client
      .prepare(
        `INSERT INTO fork_native_parent_notices (parent_thread_id, text, child_thread_ids, created_at)
         VALUES (?, 'kept', '["child"]', 5)`,
      )
      .run(parent.id);

    ensureNativeParentNoticeTables(db);
    const upgraded = listNativeParentNotices(db, parent.id);
    const schema = db.$client
      .prepare(`PRAGMA table_info(fork_native_parent_notices)`)
      .all();
    ensureNativeParentNoticeTables(db);

    expect(upgraded).toMatchObject([
      {
        text: "kept",
        childThreadIds: ["child"],
        holdUntil: null,
        deliverAfter: null,
        interactionId: null,
        chatMessage: null,
      },
    ]);
    expect(listNativeParentNotices(db, parent.id)).toEqual(upgraded);
    expect(
      db.$client.prepare(`PRAGMA table_info(fork_native_parent_notices)`).all(),
    ).toEqual(schema);
  });

  it("survives another connection adding the columns at the same moment", () => {
    const directory = mkdtempSync(join(tmpdir(), "bb-notice-columns-"));
    const path = join(directory, "bb.db");
    const db = createConnection(path);
    const other = createConnection(path);
    try {
      db.$client.exec(`
        CREATE TABLE fork_native_parent_notices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          parent_thread_id TEXT NOT NULL,
          text TEXT NOT NULL,
          child_thread_ids TEXT NOT NULL,
          blocked_since INTEGER,
          created_at INTEGER NOT NULL
        );
      `);
      const prepare = db.$client.prepare.bind(db.$client);
      const racing = vi
        .spyOn(db.$client, "prepare")
        .mockImplementationOnce((sql: string) => {
          const statement = prepare(sql);
          const all = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementationOnce(() => {
            const columns = all();
            ensureNativeParentNoticeTables(other);
            return columns;
          });
          return statement;
        });

      ensureNativeParentNoticeTables(db);

      expect(racing).toHaveBeenCalled();
      const names = other.$client
        .prepare<[], { name: string }>(
          `PRAGMA table_info(fork_native_parent_notices)`,
        )
        .all()
        .map((column) => column.name);
      expect(names.slice(6)).toEqual([
        "hold_until",
        "deliver_after",
        "interaction_id",
        "chat_message",
      ]);
    } finally {
      db.$client.close();
      other.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
