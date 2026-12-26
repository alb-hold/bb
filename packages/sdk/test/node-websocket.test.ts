import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createNodeWebsocketFactory } from "../src/node-websocket.js";
import type { BbRealtimeSocket } from "../src/transport.js";

const servers: WebSocketServer[] = [];
const sockets: BbRealtimeSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startServer() {
  const handshakes: { authorization?: string; protocols?: string }[] = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (offered) => (offered.has("bb.two") ? "bb.two" : false),
  });
  server.on("connection", (_socket, request) => {
    handshakes.push({
      authorization: request.headers.authorization,
      protocols: request.headers["sec-websocket-protocol"]?.replace(/\s+/g, ""),
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The test server has no TCP port");
  return { url: `ws://127.0.0.1:${address.port}/`, handshakes };
}

function opened(socket: BbRealtimeSocket): Promise<void> {
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("websocket failed"));
  });
}

const authorization = "Bearer test-credential";

describe("createNodeWebsocketFactory", () => {
  it.each([
    { name: "without headers", headers: undefined },
    { name: "with ready headers", headers: () => ({ authorization }) },
    { name: "with awaited headers", headers: async () => ({ authorization }) },
  ])(
    "offers the protocols and exposes the choice $name",
    async ({ headers }) => {
      const server = await startServer();
      const socket = createNodeWebsocketFactory({ headers })(server.url, [
        "bb.one",
        "bb.two",
      ]);
      await opened(socket);

      expect(server.handshakes).toEqual([
        {
          authorization: headers === undefined ? undefined : authorization,
          protocols: "bb.one,bb.two",
        },
      ]);
      expect(socket.protocol).toBe("bb.two");
    },
  );

  it.each([
    { name: "ready", headers: () => ({ authorization }) },
    { name: "awaited", headers: async () => ({ authorization }) },
  ])(
    "reports bytes the network has not taken yet with $name headers",
    async ({ headers }) => {
      const server = await startServer();
      const socket = createNodeWebsocketFactory({ headers })(server.url);
      await opened(socket);
      expect(socket.bufferedAmount).toBe(0);

      socket.send("x".repeat(32 * 1024 * 1024));

      expect(socket.bufferedAmount).toBeGreaterThan(0);
      expect(server.handshakes[0]?.protocols).toBeUndefined();
    },
  );
});
