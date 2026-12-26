import type {
  NativeTerminalActivityState,
  NativeTerminalAgentToolResult,
  NativeTerminalAgentTools,
  NativeTerminalIdleReapRequest,
  NativeTerminalLaunchSpec,
  NativeTerminalMode,
  NativeTerminalOpenQuestion,
  NativeTerminalThread,
  OperationResponse,
} from "@bb/server-contract";
import { CALLER_AUTHORIZATION_HEADER_NAME } from "@bb/config/app-surface";
import { signalRequestArgs, type CreateSdkAreaArgs } from "./common.js";

export interface NativeTerminalThreadArgs {
  signal?: AbortSignal;
  threadId: string;
}

export interface NativeTerminalLaunchArgs extends NativeTerminalThreadArgs {
  imagesAsArgv?: boolean;
  authorization?: string;
  reportsSessionStart?: boolean;
}

export interface NativeTerminalOpenArgs extends NativeTerminalThreadArgs {
  cols?: number;
  rows?: number;
}

export interface NativeTerminalAgentToolsArgs extends NativeTerminalThreadArgs {
  authorization?: string;
}

export interface NativeTerminalRecordSessionArgs extends NativeTerminalThreadArgs {
  authorization?: string;
  nativeSessionId: string;
  replacesNativeSessionId?: string;
}

export interface NativeTerminalSwitchModeArgs extends NativeTerminalThreadArgs {
  mode: NativeTerminalMode;
}

export interface NativeTerminalReportActivityArgs extends NativeTerminalThreadArgs {
  authorization?: string;
  state: NativeTerminalActivityState;
  lastAssistantText?: string;
  prompt?: string;
  questions?: NativeTerminalOpenQuestion[];
  confirms?: boolean;
  closes?: string[];
}

type NativeTerminalIdleReapArgs = NativeTerminalThreadArgs &
  NativeTerminalIdleReapRequest & { authorization: string };

export interface NativeTerminalCallAgentToolArgs extends NativeTerminalThreadArgs {
  arguments: Record<string, unknown>;
  authorization?: string;
  callId: string;
  tool: string;
}

export type NativeTerminalThreadResult = NativeTerminalThread;
export type NativeTerminalLaunchResult = NativeTerminalLaunchSpec;

export interface NativeTerminalsArea {
  get(
    args: NativeTerminalThreadArgs,
  ): Promise<NativeTerminalThreadResult | null>;
  launch(args: NativeTerminalLaunchArgs): Promise<NativeTerminalLaunchResult>;
  agentTools(
    args: NativeTerminalAgentToolsArgs,
  ): Promise<NativeTerminalAgentTools>;
  callAgentTool(
    args: NativeTerminalCallAgentToolArgs,
  ): Promise<NativeTerminalAgentToolResult>;
  open(args: NativeTerminalOpenArgs): Promise<NativeTerminalThreadResult>;
  recordSession(
    args: NativeTerminalRecordSessionArgs,
  ): Promise<NativeTerminalThreadResult>;
  switchMode(
    args: NativeTerminalSwitchModeArgs,
  ): Promise<NativeTerminalThreadResult | null>;
  reportActivity(
    args: NativeTerminalReportActivityArgs,
  ): Promise<OperationResponse>;
  updateIdleReap(
    args: NativeTerminalIdleReapArgs,
  ): Promise<{ approved: boolean }>;
}

export function createNativeTerminalsArea(
  args: CreateSdkAreaArgs,
): NativeTerminalsArea {
  const { transport } = args;
  const route = () => transport.api.v1.threads[":id"]["native-terminal"];
  return {
    async get(input) {
      const view = await transport.readJson(
        route().$get(
          { param: { id: input.threadId } },
          ...signalRequestArgs(input.signal),
        ),
      );
      if (view) view.model ??= null;
      return view;
    },
    async launch(input) {
      const signalOptions = signalRequestArgs(input.signal)[0];
      return transport.readJson(
        route().launch.$post(
          {
            param: { id: input.threadId },
            query: {
              ...(input.imagesAsArgv === true
                ? { images: "argv" as const }
                : {}),
              ...(input.reportsSessionStart === true
                ? { sessionStart: "reported" as const }
                : {}),
            },
          },
          {
            init: {
              ...signalOptions?.init,
              ...(input.authorization === undefined
                ? {}
                : {
                    headers: {
                      [CALLER_AUTHORIZATION_HEADER_NAME]: input.authorization,
                    },
                  }),
            },
          },
        ),
      );
    },
    async agentTools(input) {
      const signalOptions = signalRequestArgs(input.signal)[0];
      return transport.readJson(
        route()["agent-tools"].$get(
          { param: { id: input.threadId } },
          {
            init: {
              ...signalOptions?.init,
              ...(input.authorization === undefined
                ? {}
                : {
                    headers: {
                      [CALLER_AUTHORIZATION_HEADER_NAME]: input.authorization,
                    },
                  }),
            },
          },
        ),
      );
    },
    async callAgentTool(input) {
      const signalOptions = signalRequestArgs(input.signal)[0];
      return transport.readJson(
        route()["agent-tools"][":tool"].call.$post(
          {
            param: { id: input.threadId, tool: input.tool },
            json: { callId: input.callId, arguments: input.arguments },
          },
          {
            init: {
              ...signalOptions?.init,
              ...(input.authorization === undefined
                ? {}
                : {
                    headers: {
                      [CALLER_AUTHORIZATION_HEADER_NAME]: input.authorization,
                    },
                  }),
            },
          },
        ),
      );
    },
    async open(input) {
      return transport.readJson(
        route().open.$post(
          {
            param: { id: input.threadId },
            json: {
              ...(input.cols !== undefined ? { cols: input.cols } : {}),
              ...(input.rows !== undefined ? { rows: input.rows } : {}),
            },
          },
          ...signalRequestArgs(input.signal),
        ),
      );
    },
    async switchMode(input) {
      return transport.readJson(
        route().mode.$post(
          {
            param: { id: input.threadId },
            json: { mode: input.mode },
          },
          ...signalRequestArgs(input.signal),
        ),
      );
    },
    async reportActivity(input) {
      const signalOptions = signalRequestArgs(input.signal)[0];
      const init = {
        ...signalOptions?.init,
        ...(input.authorization === undefined
          ? {}
          : {
              headers: {
                [CALLER_AUTHORIZATION_HEADER_NAME]: input.authorization,
              },
            }),
      };
      return transport.readJson(
        route().activity.$post(
          {
            param: { id: input.threadId },
            json: {
              state: input.state,
              ...(input.lastAssistantText === undefined
                ? {}
                : { lastAssistantText: input.lastAssistantText }),
              ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
              ...(input.questions === undefined
                ? {}
                : { questions: input.questions }),
              ...(input.confirms === undefined
                ? {}
                : { confirms: input.confirms }),
              ...(input.closes === undefined ? {} : { closes: input.closes }),
            },
          },
          ...(Object.keys(init).length === 0 ? [] : [{ init }]),
        ),
      );
    },
    async updateIdleReap({ threadId, signal, authorization, ...request }) {
      return transport.readJson(
        route()["idle-reap"].$post(
          { param: { id: threadId }, json: request },
          {
            init: {
              signal,
              headers: { [CALLER_AUTHORIZATION_HEADER_NAME]: authorization },
            },
          },
        ),
      );
    },
    async recordSession(input) {
      const signalOptions = signalRequestArgs(input.signal)[0];
      const init = {
        ...signalOptions?.init,
        ...(input.authorization === undefined
          ? {}
          : {
              headers: {
                [CALLER_AUTHORIZATION_HEADER_NAME]: input.authorization,
              },
            }),
      };
      return transport.readJson(
        route().session.$post(
          {
            param: { id: input.threadId },
            json: {
              nativeSessionId: input.nativeSessionId,
              ...(input.replacesNativeSessionId === undefined
                ? {}
                : { replacesNativeSessionId: input.replacesNativeSessionId }),
            },
          },
          ...(Object.keys(init).length === 0 ? [] : [{ init }]),
        ),
      );
    },
  };
}
