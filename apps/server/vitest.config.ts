import { availableParallelism, loadavg } from "node:os";
import {
  defineWorkspaceTestConfig,
  sharedWorkerProjects,
} from "../../vitest.shared.js";

const exclude = ["dist/**", "node_modules/**"];
const deletionMatrix = "test/threads/account-pool-delete-matrix-*.test.ts";
const workerLoadFloor = Math.floor(loadavg()[0] ?? 0);
const serverTestWorkers = Math.max(1, availableParallelism() - workerLoadFloor);
const isolatedTestTimeoutMs = 30_000;

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    testTimeout: 15_000,
    maxWorkers: serverTestWorkers,
    globalSetup: ["test/setup/migrated-db-template.ts"],
    setupFiles: [
      "test/setup/stored-event-decode-freeze.ts",
      "test/setup/warm-test-harness.ts",
      "test/setup/query-plan-guard.ts",
      "../../vitest.opener-sentinel.setup.ts",
    ],
    env: {
      BB_DATA_DIR: "/tmp/bb-server-test",
      BB_SERVER_PORT: "49161",
      BB_HOST_DAEMON_PORT: "49162",
    },
    projects: [
      ...sharedWorkerProjects({
        pkgDir: __dirname,
        name: "@bb/server",
        include: ["src/**/*.test.ts", "test/**/*.test.ts"],
        exclude: [...exclude, deletionMatrix],
      }).map((project) => ({
        ...project,
        test: {
          ...project.test,
          ...(project.test.name === "@bb/server:isolated"
            ? { testTimeout: isolatedTestTimeoutMs }
            : {}),
          sequence: { groupOrder: 0 },
        },
      })),
      {
        extends: true,
        test: {
          name: "@bb/server:account-pool-delete-matrix",
          include: [deletionMatrix],
          execArgv: ["--max-old-space-size=1024"],
          exclude,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
