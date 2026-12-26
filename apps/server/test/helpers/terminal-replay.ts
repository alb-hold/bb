import { hostDaemonServerWsMessageSchema } from "@bb/host-daemon-contract";
import type { TestAppHarness } from "./test-app.js";

interface AnswerTerminalReadsArgs {
  hostId: string;
  nextSeq: () => number;
  sessionId: string;
  terminalId: string;
}

export function answerTerminalReads(
  harness: Pick<TestAppHarness, "hub"> & {
    deps: Pick<TestAppHarness["deps"], "terminalSessions">;
  },
  args: AnswerTerminalReadsArgs,
): void {
  harness.hub.registerDaemon(args.sessionId, args.hostId, {
    close() {},
    send(data: string) {
      const request = hostDaemonServerWsMessageSchema.parse(JSON.parse(data));
      if (
        request.type !== "terminal.attach" ||
        request.terminalId !== args.terminalId
      ) {
        return;
      }
      const nextSeq = args.nextSeq();
      void harness.deps.terminalSessions.handleDaemonTerminalMessage({
        hostId: args.hostId,
        sessionId: args.sessionId,
        message: {
          type: "terminal.replay",
          requestId: request.requestId,
          terminalId: args.terminalId,
          replayStartSeq: nextSeq,
          nextSeq,
          chunks: [],
        },
      });
    },
  });
}
