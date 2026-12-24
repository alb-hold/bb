import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import { CALLER_AUTHORIZATION_HEADER_NAME } from "@bb/config/app-surface";
import type { Context, Hono } from "hono";
import { ApiError } from "../errors.js";
import { operationComplete } from "../services/lib/operation-response.js";
import { runAgentToolCall } from "../internal/tool-calls.js";
import {
  updateNativeTerminalIdleReap,
  findNativeTerminalThreadView,
  listNativeTerminalAgentTools,
  requireNativeTerminalAgentToolCall,
  openNativeTerminal,
  recordNativeTerminalSession,
  takeNativeTerminalLaunchSpec,
} from "../services/threads/native-terminal-threads.js";
import {
  recordNativeTerminalActivity,
  recordNativeTerminalToolCallEvidence,
} from "../services/threads/native-terminal-activity.js";
import { switchNativeTerminalMode } from "../services/threads/native-terminal-mode.js";
import type { AppDeps } from "../types.js";

function nativeTerminalAuthorization(
  context: Pick<Context, "req">,
): string | undefined {
  return (
    context.req.header(CALLER_AUTHORIZATION_HEADER_NAME) ??
    context.req.header("authorization")
  );
}

export function registerNativeTerminalThreadRoutes(
  app: Hono,
  deps: AppDeps,
): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.nativeTerminalThreads;

  get(routes.get, (context) =>
    context.json(findNativeTerminalThreadView(deps, context.req.param("id"))),
  );

  post(routes.open, async (context, payload) =>
    context.json(
      await openNativeTerminal(deps, {
        threadId: context.req.param("id"),
        request: payload,
      }),
    ),
  );

  post(routes.launch, (context, query) =>
    context.json(
      takeNativeTerminalLaunchSpec(deps, {
        imagesAsArgv: query.images === "argv",
        reportsSessionStart: query.sessionStart === "reported",
        threadId: context.req.param("id"),
      }),
    ),
  );

  get(routes.agentTools, async (context) =>
    context.json(
      await listNativeTerminalAgentTools(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId: context.req.param("id"),
      }),
    ),
  );

  post(routes.callAgentTool, async (context, payload) => {
    const { environment, terminalSessionId, thread } =
      await requireNativeTerminalAgentToolCall(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId: context.req.param("id"),
        tool: context.req.param("tool"),
      });
    recordNativeTerminalToolCallEvidence(deps, {
      terminalSessionId,
      threadId: context.req.param("id"),
    });
    return runAgentToolCall(deps, {
      callId: payload.callId,
      environment,
      input: payload.arguments,
      requestSignal: context.req.raw.signal,
      thread,
      tool: context.req.param("tool"),
      turnId: null,
    });
  });

  post(routes.switchMode, async (context, payload) =>
    context.json(
      await switchNativeTerminalMode(deps, {
        threadId: context.req.param("id"),
        mode: payload.mode,
      }),
    ),
  );

  post(routes.reportActivity, (context, payload) => {
    recordNativeTerminalActivity(deps, {
      authorization: nativeTerminalAuthorization(context),
      threadId: context.req.param("id"),
      ...payload,
      confirms: payload.confirms ?? true,
    });
    return context.json(operationComplete());
  });

  post(routes.updateIdleReap, (context, payload) =>
    context.json({
      approved: updateNativeTerminalIdleReap(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId: context.req.param("id"),
        ...payload,
      }),
    }),
  );

  post(routes.recordSession, (context, payload) =>
    context.json(
      recordNativeTerminalSession(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId: context.req.param("id"),
        nativeSessionId: payload.nativeSessionId,
        ...(payload.replacesNativeSessionId === undefined
          ? {}
          : { replacesNativeSessionId: payload.replacesNativeSessionId }),
      }),
    ),
  );
}
