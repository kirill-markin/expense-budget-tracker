import { isChatRequestId, type ChatRequestFailureMetadata } from "@expense-budget-tracker/sentry-policy";

type ChatFailureDetails = Omit<ChatRequestFailureMetadata, "operation">;

export class ChatTransportError extends Error {
  public constructor(
    message: string,
    public readonly details?: ChatFailureDetails,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const chatResponseFailureDetails = (
  response: Response,
  stage: ChatFailureDetails["stage"],
  kind: ChatFailureDetails["kind"],
): ChatFailureDetails => {
  const requestId = response.headers.get("X-Request-Id");
  return {
    stage,
    kind,
    status: response.status,
    ...(isChatRequestId(requestId) && { requestId }),
  };
};

// Synchronous preflight errors occur before fetch (for example, missing CSRF).
export const awaitChatResponse = async (request: Promise<Response>): Promise<Response> => {
  try {
    return await request;
  } catch (error) {
    const cause = toError(error);
    throw new ChatTransportError(cause.message, { stage: "request", kind: "network" }, { cause });
  }
};

export const readChatHttpError = async (
  response: Response,
  formatMessage: (body: string) => string,
): Promise<ChatTransportError> => {
  const details = chatResponseFailureDetails(response, "response", "http");
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    const cause = toError(error);
    return new ChatTransportError(cause.message, details, { cause });
  }
  return new ChatTransportError(formatMessage(body), details);
};

export const readChatJsonResponse = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch (error) {
    const cause = toError(error);
    const details = error instanceof SyntaxError
      ? chatResponseFailureDetails(response, "decode", "invalid-response")
      : chatResponseFailureDetails(response, "response", "network");
    throw new ChatTransportError(cause.message, details, { cause });
  }
};
