import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import { CALLER_AUTHORIZATION_HEADER_NAME } from "@bb/config/app-surface";
import type { Hono } from "hono";
import { getRequestAccess, requestCaller } from "../request-access.js";
import {
  getRequestSource,
  type RequestHeaderReader,
} from "../request-context.js";
import { ApiError } from "../errors.js";
import { requireThreadEnvironment } from "../services/lib/entity-lookup.js";
import { operationComplete } from "../services/lib/operation-response.js";
import { runAgentToolCall } from "../internal/tool-calls.js";
import {
  updateNativeTerminalIdleReap,
  findNativeTerminalThreadView,
  listNativeTerminalAgentTools,
  requireNativeTerminalAgentToolCall,
  openNativeTerminal,
  recordNativeTerminalSession,
  requireNativeTerminalToolCredential,
  takeNativeTerminalLaunchSpec,
} from "../services/threads/native-terminal-threads.js";
import {
  recordNativeTerminalActivity,
  recordNativeTerminalToolCallEvidence,
} from "../services/threads/native-terminal-activity.js";
import { switchNativeTerminalMode } from "../services/threads/native-terminal-mode.js";
import type { AppDeps } from "../types.js";

function nativeTerminalAuthorization(
  context: RequestHeaderReader,
): string | undefined {
  return (
    context.req.header(CALLER_AUTHORIZATION_HEADER_NAME) ??
    context.req.header("authorization")
  );
}

function assertNativeTerminalMachineAccess(
  context: Parameters<typeof getRequestAccess>[0] &
    Parameters<typeof getRequestSource>[0] &
    RequestHeaderReader,
  deps: AppDeps,
  threadId: string,
  requireThreadToken = false,
  requireTerminalCredential = false,
): void {
  if (getRequestAccess(context).kind !== "machine") return;
  const caller = requestCaller(context, deps.db, deps.config.dataDir);
  const { environment } = requireThreadEnvironment(deps.db, threadId);
  if (
    caller.kind !== "machine" ||
    caller.hostId === null ||
    caller.hostId !== environment.hostId
  ) {
    throw new ApiError(
      403,
      "invalid_request",
      "Thread does not belong to the authenticated host",
    );
  }
  if (requireThreadToken) {
    const source = getRequestSource(context);
    if (source.kind !== "agent" || source.threadId !== threadId) {
      throw new ApiError(401, "unauthorized", "Unauthorized");
    }
  }
  if (requireTerminalCredential) {
    requireNativeTerminalToolCredential(deps, {
      authorization: nativeTerminalAuthorization(context),
      threadId,
    });
  }
}

export function registerNativeTerminalThreadRoutes(
  app: Hono,
  deps: AppDeps,
): void {
  const { get, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.nativeTerminalThreads;

  get(routes.get, (context) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    return context.json(findNativeTerminalThreadView(deps, threadId));
  });

  post(routes.open, async (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId, true);
    return context.json(
      await openNativeTerminal(deps, { threadId, request: payload }),
    );
  });

  post(routes.launch, (context, query) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId, false, true);
    return context.json(
      takeNativeTerminalLaunchSpec(deps, {
        imagesAsArgv: query.images === "argv",
        reportsSessionStart: query.sessionStart === "reported",
        threadId,
      }),
    );
  });

  get(routes.agentTools, async (context) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    return context.json(
      await listNativeTerminalAgentTools(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId,
      }),
    );
  });

  post(routes.callAgentTool, async (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    const { environment, terminalSessionId, thread } =
      await requireNativeTerminalAgentToolCall(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId,
        tool: context.req.param("tool"),
      });
    recordNativeTerminalToolCallEvidence(deps, {
      terminalSessionId,
      threadId,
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

  post(routes.switchMode, async (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId, true);
    return context.json(
      await switchNativeTerminalMode(deps, {
        threadId,
        mode: payload.mode,
      }),
    );
  });

  post(routes.reportActivity, (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    recordNativeTerminalActivity(deps, {
      authorization: nativeTerminalAuthorization(context),
      threadId,
      ...payload,
      confirms: payload.confirms ?? true,
    });
    return context.json(operationComplete());
  });

  post(routes.updateIdleReap, (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    return context.json({
      approved: updateNativeTerminalIdleReap(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId,
        ...payload,
      }),
    });
  });

  post(routes.recordSession, (context, payload) => {
    const threadId = context.req.param("id");
    assertNativeTerminalMachineAccess(context, deps, threadId);
    return context.json(
      recordNativeTerminalSession(deps, {
        authorization: nativeTerminalAuthorization(context),
        threadId,
        nativeSessionId: payload.nativeSessionId,
        ...(payload.replacesNativeSessionId === undefined
          ? {}
          : { replacesNativeSessionId: payload.replacesNativeSessionId }),
      }),
    );
  });
}
