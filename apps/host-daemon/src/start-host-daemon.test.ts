import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeHostAuthState } from "./auth-state.js";

const HOST_ID = "host_restart_test";
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

function startDaemon(args: {
  root: string;
  dataDir: string;
  serverPort: number;
  localApiPort: number;
}): ChildProcess {
  const child = spawn(
    process.execPath,
    [
      "--conditions=source",
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `const { startHostDaemon } = await import("./src/start-host-daemon.ts");
       await startHostDaemon({
         hostId: ${JSON.stringify(HOST_ID)},
         bbExecutableDirectory: ${JSON.stringify(join(args.root, "bin"))},
         serverHeaders: { "x-restart-test": "signed" },
       });`,
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        HOME: args.root,
        TMPDIR: args.root,
        BB_DATA_DIR: args.dataDir,
        BB_SERVER_URL: `http://127.0.0.1:${args.serverPort}`,
        BB_HOST_DAEMON_PORT: String(args.localApiPort),
      },
      stdio: "ignore",
    },
  );
  cleanups.push(() => stop(child));
  return child;
}

describe("startHostDaemon", () => {
  it.skipIf(process.platform === "win32")(
    "gives terminals from before a restart the same address for bb",
    { timeout: 60_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), "bb-daemon-restart-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const dataDir = join(root, "data");
      await mkdir(join(root, "bin"), { recursive: true });
      await mkdir(dataDir);
      await writeFile(join(root, "bin", "bb"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      await writeHostAuthState(dataDir, {
        hostId: HOST_ID,
        hostKey: "test-host-key",
      });

      const bbServer = http.createServer((request, response) => {
        response.writeHead(503).end(String(request.headers["x-restart-test"]));
      });
      const serverPort = await listen(bbServer);
      cleanups.push(async () => {
        bbServer.closeAllConnections();
        bbServer.close();
      });
      const reserved = net.createServer();
      const localApiPort = await listen(reserved);
      reserved.close();
      await once(reserved, "close");

      const daemonArgs = { root, dataDir, serverPort, localApiPort };
      const portFile = join(dataDir, "machine-auth-proxy-port");
      const first = startDaemon(daemonArgs);
      let address = "";
      const askThroughProxy = async () =>
        (await fetch(`${address}/anything`)).text();
      await expect
        .poll(
          async () => {
            address = `http://127.0.0.1:${(await readFile(portFile, "utf8")).trim()}`;
            return askThroughProxy();
          },
          { timeout: 25_000 },
        )
        .toBe("signed");

      await stop(first);
      await expect(askThroughProxy()).rejects.toThrow();

      startDaemon(daemonArgs);
      await expect.poll(askThroughProxy, { timeout: 25_000 }).toBe("signed");
    },
  );
});
