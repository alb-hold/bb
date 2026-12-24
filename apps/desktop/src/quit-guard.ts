import type { DesktopQuitStatus } from "@bb/server-contract";
import { z } from "zod";

export interface QuitActivity {
  activeThreads: number;
  nativeTerminals: number;
}

export interface DesktopQuitActivityStatus extends DesktopQuitStatus {
  nativeTerminalCount: number;
}

export async function readDesktopQuitActivityStatus(args: {
  readServerStatus(): Promise<DesktopQuitStatus>;
  readActivity(): Promise<QuitActivity>;
}): Promise<DesktopQuitActivityStatus> {
  const status = await args.readServerStatus();
  if (!status.confirmDesktopQuit) return { ...status, nativeTerminalCount: 0 };
  const { nativeTerminals } = await args.readActivity();
  return {
    confirmDesktopQuit: true,
    runningAgentCount: status.runningAgentCount + nativeTerminals,
    nativeTerminalCount: nativeTerminals,
  };
}

const threadSchema = z.object({
  id: z.string(),
  status: z.enum([
    "pending",
    "idle",
    "starting",
    "active",
    "stopping",
    "error",
  ]),
  nativeTerminal: z.boolean().optional(),
});
const nativeSchema = z.object({
  terminal: z
    .object({
      status: z.enum(["starting", "running", "disconnected", "exited"]),
    })
    .nullable(),
});

export async function queryQuitActivity(args: {
  serverUrl: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}): Promise<QuitActivity> {
  async function read(path: string): Promise<unknown> {
    const url = new URL(args.serverUrl);
    url.pathname = `/api/v1/${path.split("?")[0]}`;
    url.search = path.split("?")[1] ?? "";
    url.hash = "";
    const response = await args.fetchImpl(url.toString(), {
      signal: args.signal,
      credentials: "include",
    });
    if (!response.ok)
      throw new Error(`Quit activity query failed: ${response.status}`);
    return response.json();
  }
  const threads = z
    .array(threadSchema)
    .parse(await read("threads?includeHidden=true&archived=false"));
  const terminals = await Promise.all(
    threads
      .filter((thread) => thread.nativeTerminal)
      .map(
        async (thread) =>
          nativeSchema.parse(
            await read(
              `threads/${encodeURIComponent(thread.id)}/native-terminal`,
            ),
          ).terminal,
      ),
  );
  return {
    activeThreads: threads.filter((thread) =>
      ["starting", "active", "stopping"].includes(thread.status),
    ).length,
    nativeTerminals: terminals.filter(
      (terminal) =>
        terminal !== null && ["starting", "running"].includes(terminal.status),
    ).length,
  };
}
