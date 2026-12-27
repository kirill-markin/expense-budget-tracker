import { CHAT_REQUEST_MODEL_ID } from "@/lib/chatModels";
import { isDemoModeFromRequest } from "@/lib/demoMode";
import { ti } from "@/i18n/serverT";
import { handleRoute } from "@/server/api/handleRoute";
import { admitDemoChatTurn } from "@/server/chat/demoRateLimit";
import {
  createChatErrorLogEvent,
  logHandledChatFailure,
} from "@/server/chat/logging";
import {
  buildChatRequestDiagnostics,
  extractChatRequestContext,
  InvalidChatTimezoneError,
  isSupportedChatRequestModel,
  parseChatRequestBody,
  toChatHistoryResponse,
  type ChatRequestBody,
  type ChatRequestContext,
} from "@/server/chat/http/request";
import {
  mapStoreErrorToRouteError,
  resolveSnapshotWithRunRecovery,
} from "@/server/chat/http/sessionRecovery";
import {
  CHAT_STREAM_HEARTBEAT_INTERVAL_MS,
  createChatEventStream,
} from "@/server/chat/http/sse";
import { createChatModelRoutingLogEvent } from "@/server/chat/modelRouting";
import {
  releaseChatRunStartReservation,
  reserveChatRunStart,
  startPersistedChatRun,
} from "@/server/chat/runtime/runtime";
import {
  admitChatRunStart,
  ChatSessionConflictError,
  ChatSessionNotFoundError,
  ChatTurnCancelledError,
  type ChatSessionSnapshot,
  createFreshChatSession,
  getChatSessionSnapshot,
  getLatestChatSessionId,
  prepareChatRun,
  requireAcceptedChatTurn,
} from "@/server/chat/store";
import { log } from "@/server/logger";
import { getRequestUserLocale } from "@/server/userSettings";
import {
  CHAT_SERVER_DRAINING_MESSAGE,
  isServerDraining,
} from "@/server/shutdownCoordinator";

type GetChatRouteDependencies = Readonly<{
  resolveSnapshotWithRunRecovery: typeof resolveSnapshotWithRunRecovery;
}>;

type PostChatRouteDependencies = Readonly<{
  getRequestUserLocale: typeof getRequestUserLocale;
  resolveSnapshotWithRunRecovery: typeof resolveSnapshotWithRunRecovery;
  reserveChatRunStart: typeof reserveChatRunStart;
  releaseChatRunStartReservation: typeof releaseChatRunStartReservation;
  prepareChatRun: typeof prepareChatRun;
  admitChatRunStart: typeof admitChatRunStart;
  requireAcceptedChatTurn: typeof requireAcceptedChatTurn;
  startPersistedChatRun: typeof startPersistedChatRun;
  isDemoModeFromRequest: typeof isDemoModeFromRequest;
  admitDemoChatTurn: typeof admitDemoChatTurn;
  isServerDraining: typeof isServerDraining;
  log: typeof log;
}>;

type ChatDeleteRouteDependencies = Readonly<{
  getChatSessionSnapshot: typeof getChatSessionSnapshot;
  getLatestChatSessionId: typeof getLatestChatSessionId;
  createFreshChatSession: typeof createFreshChatSession;
}>;

const DEFAULT_GET_CHAT_ROUTE_DEPENDENCIES: GetChatRouteDependencies = {
  resolveSnapshotWithRunRecovery,
};

const DEFAULT_POST_CHAT_ROUTE_DEPENDENCIES: PostChatRouteDependencies = {
  getRequestUserLocale,
  resolveSnapshotWithRunRecovery,
  reserveChatRunStart,
  releaseChatRunStartReservation,
  prepareChatRun,
  admitChatRunStart,
  requireAcceptedChatTurn,
  startPersistedChatRun,
  isDemoModeFromRequest,
  admitDemoChatTurn,
  isServerDraining,
  log,
};

const DEFAULT_CHAT_DELETE_ROUTE_DEPENDENCIES: ChatDeleteRouteDependencies = {
  getChatSessionSnapshot,
  getLatestChatSessionId,
  createFreshChatSession,
};

export const CHAT_STREAM_DRAINING_ERROR = CHAT_SERVER_DRAINING_MESSAGE;
export const CHAT_REQUEST_ACCEPTANCE_HEADER = "X-Chat-Request-Acceptance";

const createAcceptedChatTurnResponse = (
  sessionId: string,
): Response =>
  new Response(null, {
    status: 202,
    headers: {
      [CHAT_REQUEST_ACCEPTANCE_HEADER]: "accepted",
      "X-Chat-Session-Id": sessionId,
    },
  });

const createPendingChatTurnResponse = (): Response =>
  new Response("Chat turn acceptance is still pending", {
    status: 503,
    headers: {
      [CHAT_REQUEST_ACCEPTANCE_HEADER]: "unknown",
    },
  });

export const getChatRouteWithDeps = async (
  request: Request,
  dependencies: GetChatRouteDependencies,
): Promise<Response> =>
  handleRoute(
    { route: "/api/chat", method: "GET", internalErrorMessage: "Chat history load failed" },
    async (): Promise<Response> => {
      const context = extractChatRequestContext(request);
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? undefined;

      try {
        const snapshot = await dependencies.resolveSnapshotWithRunRecovery(
          context.userId,
          context.workspaceId,
          sessionId,
        );
        return Response.json(toChatHistoryResponse(snapshot));
      } catch (error) {
        return mapStoreErrorToRouteError(error);
      }
    },
  );

export const postChatRouteWithDeps = async (
  request: Request,
  dependencies: PostChatRouteDependencies,
): Promise<Response> => {
  if (dependencies.isServerDraining()) {
    dependencies.log({
      domain: "api",
      action: "shutdown_chat_request_rejected",
      route: "/api/chat",
      method: "POST",
    });
    return new Response(CHAT_STREAM_DRAINING_ERROR, { status: 503 });
  }

  let body: ChatRequestBody;
  try {
    body = parseChatRequestBody(await request.json());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof InvalidChatTimezoneError) {
      dependencies.log({
        domain: "chat",
        action: "timezone_rejected",
        route: "/api/chat",
        timezone: error.timezone,
      });
    }
    return new Response(message, { status: 400 });
  }

  if (!isSupportedChatRequestModel(body.model)) {
    return new Response(`Unsupported model: ${body.model}. Expected ${CHAT_REQUEST_MODEL_ID}`, { status: 400 });
  }

  const requestId = crypto.randomUUID();
  const envKey = "OPENAI_API_KEY";
  const apiKey = process.env[envKey];
  if (apiKey === undefined || apiKey === "") {
    const diagnostics = buildChatRequestDiagnostics(requestId, body.model, body.content);
    const error = new Error(`${envKey} environment variable is not set`);
    logHandledChatFailure({ diagnostics, stage: "config", logError: error.message, error, writeLog: dependencies.log });
    return new Response(`${envKey} environment variable is not set`, {
      status: 500,
    });
  }

  let context: ChatRequestContext;
  try {
    context = extractChatRequestContext(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const diagnostics = buildChatRequestDiagnostics(requestId, body.model, body.content);
    dependencies.log(createChatErrorLogEvent(diagnostics, "auth", error));
    return new Response(message, { status: 401 });
  }

  try {
    const rateLimitDecision = await dependencies.admitDemoChatTurn(
      context.userId,
      context.email,
    );
    if (rateLimitDecision.kind === "refused") {
      dependencies.log({
        domain: "chat",
        action: "demo_turn_rate_limited",
        route: "/api/chat",
        userId: context.userId,
        recentTurnCount: rateLimitDecision.recentTurnCount,
        limit: rateLimitDecision.limit,
      });
      return new Response(
        ti(
          await dependencies.getRequestUserLocale(request, context.userId, context.workspaceId),
          "chat.demoRateLimitReached",
          { limit: rateLimitDecision.limit },
        ),
        { status: 429 },
      );
    }

    const snapshot = await dependencies.resolveSnapshotWithRunRecovery(
      context.userId,
      context.workspaceId,
      body.sessionId,
    );

    const diagnostics = buildChatRequestDiagnostics(
      requestId,
      body.model,
      body.content,
      context.userId,
      context.workspaceId,
      snapshot.sessionId,
    );
    const turnId = body.turnId ?? crypto.randomUUID();

    const reservationResult = dependencies.reserveChatRunStart(
      snapshot.sessionId,
      turnId,
    );
    if (reservationResult.kind === "same_turn_pending") {
      return createPendingChatTurnResponse();
    }
    if (reservationResult.kind === "same_turn_accepted") {
      await dependencies.requireAcceptedChatTurn(
        context.userId,
        context.workspaceId,
        snapshot.sessionId,
        turnId,
      );
      return createAcceptedChatTurnResponse(snapshot.sessionId);
    }
    if (reservationResult.kind === "conflict") {
      throw new ChatSessionConflictError(snapshot.sessionId);
    }
    const reservation = reservationResult.reservation;

    let runtimeStarted = false;
    try {
      const locale = await dependencies.getRequestUserLocale(request, context.userId, context.workspaceId);
      const prepareResult = await dependencies.prepareChatRun(
        context.userId,
        context.workspaceId,
        snapshot.sessionId,
        body.content,
        turnId,
        locale,
      );
      if (prepareResult.kind === "already_accepted") {
        return createAcceptedChatTurnResponse(prepareResult.sessionId);
      }
      const preparedRun = prepareResult.preparedRun;
      await dependencies.admitChatRunStart(
        context.userId,
        context.workspaceId,
        preparedRun.sessionId,
        preparedRun.activeRunId,
      );
      dependencies.log(createChatModelRoutingLogEvent({
        requestedModel: body.model,
        decision: preparedRun.modelRouting,
        requestId,
        userId: context.userId,
        workspaceId: context.workspaceId,
        sessionId: preparedRun.sessionId,
      }));
      const runtimeParams = {
        requestId,
        userId: context.userId,
        workspaceId: context.workspaceId,
        sessionId: preparedRun.sessionId,
        model: preparedRun.modelRouting.effectiveModel,
        messageCount: diagnostics.messageCount,
        hasAttachments: diagnostics.hasAttachments,
        attachmentFileNames: diagnostics.attachmentFileNames,
      };
      const events = dependencies.startPersistedChatRun({
        requestId,
        userId: context.userId,
        workspaceId: context.workspaceId,
        sessionId: preparedRun.sessionId,
        activeRunId: preparedRun.activeRunId,
        locale,
        timezone: body.timezone,
        isDemoMode: dependencies.isDemoModeFromRequest(request),
        assistantItemId: preparedRun.assistantItem.itemId,
        localMessages: preparedRun.localMessages,
        turnInput: preparedRun.turnInput,
        modelRouting: preparedRun.modelRouting,
        diagnostics: runtimeParams,
      }, reservation);
      runtimeStarted = true;

      const stream = createChatEventStream({
        events,
        heartbeatIntervalMs: CHAT_STREAM_HEARTBEAT_INTERVAL_MS,
        onStreamError: ({ message, error }): void => {
          logHandledChatFailure({ diagnostics, stage: "stream", logError: message, error, writeLog: dependencies.log });
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Chat-Session-Id": preparedRun.sessionId,
        },
      });
    } finally {
      if (!runtimeStarted) {
        dependencies.releaseChatRunStartReservation(reservation);
      }
    }
  } catch (error) {
    if (
      error instanceof ChatSessionNotFoundError
      || error instanceof ChatSessionConflictError
      || error instanceof ChatTurnCancelledError
    ) {
      return new Response(
        error instanceof ChatSessionConflictError
          ? "Chat session already has an active response"
          : error.message,
        {
          status: error instanceof ChatSessionNotFoundError
            ? 404
            : 409,
        },
      );
    }

    const diagnostics = buildChatRequestDiagnostics(
      requestId,
      body.model,
      body.content,
      context.userId,
      context.workspaceId,
      body.sessionId,
    );
    dependencies.log(createChatErrorLogEvent(diagnostics, "agent", error));
    throw error;
  }
};

export const deleteChatRouteWithDeps = async (
  request: Request,
  dependencies: ChatDeleteRouteDependencies,
): Promise<Response> =>
  handleRoute(
    { route: "/api/chat", method: "DELETE", internalErrorMessage: "Chat reset failed" },
    async (): Promise<Response> => {
      const context = extractChatRequestContext(request);
      const sessionId = new URL(request.url).searchParams.get("sessionId") ?? undefined;

      let targetSnapshot: ChatSessionSnapshot | null = null;
      try {
        if (sessionId !== undefined) {
          targetSnapshot = await dependencies.getChatSessionSnapshot(
            context.userId,
            context.workspaceId,
            sessionId,
          );
        } else {
          const latestSessionId = await dependencies.getLatestChatSessionId(context.userId, context.workspaceId);
          if (latestSessionId !== null) {
            targetSnapshot = await dependencies.getChatSessionSnapshot(
              context.userId,
              context.workspaceId,
              latestSessionId,
            );
          }
        }
      } catch (error) {
        return mapStoreErrorToRouteError(error);
      }

      if (targetSnapshot !== null && targetSnapshot.messages.length === 0) {
        return Response.json({ ok: true, sessionId: targetSnapshot.sessionId });
      }

      const newSessionId = await dependencies.createFreshChatSession(context.userId, context.workspaceId);
      return Response.json({ ok: true, sessionId: newSessionId });
    },
  );

export const GET = async (request: Request): Promise<Response> =>
  getChatRouteWithDeps(request, DEFAULT_GET_CHAT_ROUTE_DEPENDENCIES);

export const POST = async (request: Request): Promise<Response> =>
  postChatRouteWithDeps(request, DEFAULT_POST_CHAT_ROUTE_DEPENDENCIES);

export const DELETE = async (request: Request): Promise<Response> =>
  deleteChatRouteWithDeps(request, DEFAULT_CHAT_DELETE_ROUTE_DEPENDENCIES);
