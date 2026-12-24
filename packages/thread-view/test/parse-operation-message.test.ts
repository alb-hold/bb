import { describe, expect, it } from "vitest";
import type { ThreadEvent } from "@bb/domain";
import { parseOperationMessage } from "../src/parse-operation-message.js";

const THREAD_ID = "thr_fixauth";

describe("parseOperationMessage operation titles", () => {
  it("renders provider environment provenance and only opted-in values", () => {
    const event: ThreadEvent = {
      type: "provider.env-resolved",
      threadId: THREAD_ID,
      providerThreadId: "provider-thread-1",
      scope: { kind: "thread" },
      entries: [
        {
          name: "PLUGIN_TOKEN",
          source: { plugin: "auth-proxy" },
          reason: "Authenticate provider traffic",
        },
        {
          name: "PROXY_URL",
          source: { plugin: "auth-proxy" },
          value: "http://127.0.0.1:3334/proxy",
          reason: "Route provider traffic",
        },
      ],
    };
    const message = parseOperationMessage(
      event,
      {
        id: "event-provider-env",
        seq: 1,
        createdAt: 1,
      },
      { includeDiagnosticOperations: true, threadName: "" },
    );

    expect(
      parseOperationMessage(event, { id: "hidden", seq: 1, createdAt: 1 }),
    ).toBeNull();
    expect(message).toMatchObject({
      kind: "operation",
      title: "Provider environment resolved",
      detail: [
        "PLUGIN_TOKEN=•••••• (auth-proxy) — Authenticate provider traffic",
        "PROXY_URL=•••••• (auth-proxy) — Route provider traffic",
      ].join("\n"),
    });
  });

  it("masks plaintext plugin, core and machine values and keeps bb shell values", () => {
    const event: ThreadEvent = {
      type: "provider.env-resolved",
      threadId: THREAD_ID,
      providerThreadId: "provider-thread-1",
      scope: { kind: "thread" },
      entries: [
        { name: "PATH", source: "shell", value: "/fake/shell/bin" },
        { name: "GH_TOKEN", source: "shell", value: "fake-machine-secret-789" },
        {
          name: "PLUGIN_TOKEN",
          source: { plugin: "auth-proxy" },
          value: "fake-secret-123",
        },
        {
          name: "CORE_TOKEN",
          source: { core: "machine-environment" },
          value: "fake-core-secret-456",
        },
      ],
    };
    const message = parseOperationMessage(
      event,
      { id: "event-provider-env", seq: 1, createdAt: 1 },
      { includeDiagnosticOperations: true, threadName: "" },
    );

    expect(message).toMatchObject({
      kind: "operation",
      detail: [
        "PATH=/fake/shell/bin (shell)",
        "GH_TOKEN=•••••• (shell)",
        "PLUGIN_TOKEN=•••••• (auth-proxy)",
        "CORE_TOKEN=•••••• (machine-environment)",
      ].join("\n"),
    });
  });
});
