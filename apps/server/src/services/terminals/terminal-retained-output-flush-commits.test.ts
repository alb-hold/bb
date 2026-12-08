import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createConnection,
  createTerminalSession,
  getRetainedTerminalOutput,
  migrate,
} from "@bb/db";
import {
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../../test/helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../../../test/helpers/test-app.js";

const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function countWalCommits(walPath: string): { commits: number; frames: number } {
  const wal = readFileSync(walPath);
  if (wal.byteLength < WAL_HEADER_BYTES) return { commits: 0, frames: 0 };
  const pageSize = wal.readUInt32BE(8);
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  let commits = 0;
  let frames = 0;
  for (
    let offset = WAL_HEADER_BYTES;
    offset + WAL_FRAME_HEADER_BYTES + pageSize <= wal.byteLength;
    offset += WAL_FRAME_HEADER_BYTES + pageSize
  ) {
    if (
      wal.readUInt32BE(offset + 8) !== salt1 ||
      wal.readUInt32BE(offset + 12) !== salt2
    ) {
      break;
    }
    frames += 1;
    if (wal.readUInt32BE(offset + 4) !== 0) commits += 1;
  }
  return { commits, frames };
}

async function setup(terminalCount: number) {
  const dir = mkdtempSync(join(tmpdir(), "bb-retained-commits-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "bb.db");
  const db = createConnection(dbPath);
  migrate(db);
  db.$client.pragma("wal_autocheckpoint = 0");
  const harness: TestAppHarness = await createTestAppHarness({ db });
  cleanups.push(() => harness.cleanup());
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const thread = seedThread(harness.deps, { projectId: project.id });
  const terminals = Array.from({ length: terminalCount }, (_, index) =>
    createTerminalSession(db, {
      cols: 80,
      environmentId: null,
      hostId: host.id,
      daemonSessionId: session.id,
      initialCwd: "/tmp",
      rows: 24,
      status: "running",
      threadId: thread.id,
      title: `streaming ${index}`,
    }),
  );
  const lifecycle = harness.deps.terminalSessions as unknown as {
    options: Record<string, unknown>;
    flushAllRetainedOutputForTimer(): void;
  };
  const scheduled: Array<() => void> = [];
  lifecycle.options.retainedOutputTimerClock = () => 0;
  lifecycle.options.retainedOutputTimerScheduler = (callback: () => void) =>
    scheduled.push(callback);
  return { db, dbPath, harness, host, lifecycle, scheduled, session, terminals };
}

describe("retained terminal output timer flush", () => {
  it("commits one transaction per timer pass across all streaming terminals", async () => {
    const fixture = await setup(8);
    const chunksFor = (index: number, start: number) =>
      Array.from({ length: 6 }, (_, offset) => ({
        seq: start + offset,
        dataBase64: Buffer.from(
          `terminal ${index} line ${start + offset}\r\n`,
        ).toString("base64"),
      }));
    for (const [index, terminal] of fixture.terminals.entries()) {
      fixture.harness.deps.terminalSessions.recordDirectTerminalOutputBatch({
        daemonSessionId: fixture.session.id,
        terminalId: terminal.id,
        chunks: chunksFor(index, 0),
      });
    }
    fixture.db.$client.pragma("wal_checkpoint(TRUNCATE)");

    fixture.lifecycle.flushAllRetainedOutputForTimer();

    expect(fixture.scheduled).toHaveLength(0);
    expect(countWalCommits(`${fixture.dbPath}-wal`).commits).toBe(1);
    for (const [index, terminal] of fixture.terminals.entries()) {
      expect(
        getRetainedTerminalOutput(fixture.db, {
          hostId: fixture.host.id,
          terminalSessionId: terminal.id,
          now: Date.now(),
        }),
      ).toEqual(chunksFor(index, 0));
    }
  });

  it("bounds each timer pass to the fake-clock budget and continues on the next tick", async () => {
    const fixture = await setup(14);
    let now = 0;
    fixture.lifecycle.options.retainedOutputTimerClock = () => {
      now += 11;
      return now;
    };
    const chunk = (index: number) => ({
      seq: 0,
      dataBase64: Buffer.from(`terminal ${index} output`).toString("base64"),
    });
    for (const [index, terminal] of fixture.terminals.entries()) {
      fixture.harness.deps.terminalSessions.recordDirectTerminalOutputBatch({
        daemonSessionId: fixture.session.id,
        terminalId: terminal.id,
        chunks: [chunk(index)],
      });
    }
    fixture.db.$client.pragma("wal_checkpoint(TRUNCATE)");

    fixture.lifecycle.flushAllRetainedOutputForTimer();

    expect(fixture.scheduled).toHaveLength(1);
    expect(countWalCommits(`${fixture.dbPath}-wal`).commits).toBe(1);
    const retainedCount = () =>
      fixture.db.$client
        .prepare("SELECT COUNT(*) AS count FROM fork_terminal_output")
        .get() as { count: number };
    expect(retainedCount().count).toBe(2);
    while (fixture.scheduled.length > 0) fixture.scheduled.shift()!();
    expect(retainedCount().count).toBe(14);
  });

  it("requeues the whole pass when its commit fails", async () => {
    const fixture = await setup(3);
    const chunkFor = (title: string) => ({
      seq: 0,
      dataBase64: Buffer.from(`${title} output`).toString("base64"),
    });
    for (const terminal of fixture.terminals) {
      fixture.harness.deps.terminalSessions.recordDirectTerminalOutputBatch({
        daemonSessionId: fixture.session.id,
        terminalId: terminal.id,
        chunks: [chunkFor(terminal.title)],
      });
    }
    const last = fixture.terminals.at(-1);
    if (!last) throw new Error("missing terminal");
    fixture.db.$client.exec(
      `CREATE TEMP TRIGGER fail_retained_commit AFTER INSERT ON main.fork_terminal_output
       WHEN NEW.terminal_session_id = '${last.id}'
       BEGIN
         INSERT INTO fork_terminal_tab_dismissals
           (terminal_session_id, host_id, dismissed_at, expires_at)
         VALUES ('missing-terminal', 'missing-host', 0, 0);
       END`,
    );
    fixture.db.$client.pragma("defer_foreign_keys = ON");
    const retained = () =>
      fixture.terminals.map((terminal) =>
        getRetainedTerminalOutput(fixture.db, {
          hostId: fixture.host.id,
          terminalSessionId: terminal.id,
          now: Date.now(),
        }),
      );

    fixture.lifecycle.flushAllRetainedOutputForTimer();

    expect(
      fixture.db.$client
        .prepare("SELECT COUNT(*) AS count FROM fork_terminal_output")
        .get(),
    ).toEqual({ count: 0 });
    fixture.db.$client.exec("DROP TRIGGER temp.fail_retained_commit");
    expect(fixture.scheduled).toHaveLength(1);
    fixture.scheduled.shift()!();
    expect(retained()).toEqual(
      fixture.terminals.map((terminal) => [chunkFor(terminal.title)]),
    );
  });

  it("keeps the other terminals' output when one terminal's append fails", async () => {
    const fixture = await setup(3);
    const [first, broken, last] = fixture.terminals;
    if (!first || !broken || !last) throw new Error("missing terminals");
    const chunk = (seq: number, text: string) => ({
      seq,
      dataBase64: Buffer.from(text).toString("base64"),
    });
    for (const terminal of [first, broken, last]) {
      fixture.harness.deps.terminalSessions.recordDirectTerminalOutputBatch({
        daemonSessionId: fixture.session.id,
        terminalId: terminal.id,
        chunks: [chunk(0, `${terminal.title} output`)],
      });
    }
    fixture.db.$client
      .prepare(
        `INSERT INTO fork_terminal_output
           (terminal_session_id, host_id, chunks_json, byte_length, retained_at, expires_at)
         VALUES (?, ?, 'not json', 1, 0, NULL)`,
      )
      .run(broken.id, fixture.host.id);

    fixture.lifecycle.flushAllRetainedOutputForTimer();

    for (const terminal of [first, last]) {
      expect(
        getRetainedTerminalOutput(fixture.db, {
          hostId: fixture.host.id,
          terminalSessionId: terminal.id,
          now: Date.now(),
        }),
      ).toEqual([chunk(0, `${terminal.title} output`)]);
    }
    expect(
      fixture.db.$client
        .prepare(
          "SELECT chunks_json AS chunksJson FROM fork_terminal_output WHERE terminal_session_id = ?",
        )
        .get(broken.id),
    ).toEqual({ chunksJson: "not json" });
  });
});
