"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { awaitChatResponse, chatResponseFailureDetails, ChatTransportError, readChatHttpError, readChatJsonResponse } from "../../chatRequestFailure";
import type { AccountMentionSuggestion } from "./accountMentions";

const accountSuggestionSchema = z.object({
  accountId: z.string(),
  currency: z.string(),
}).strict();

const accountSuggestionsSchema = z.array(accountSuggestionSchema);

export type AccountSuggestionsState = Readonly<{
  status: "loading" | "loaded" | "error";
  suggestions: ReadonlyArray<AccountMentionSuggestion>;
  failure: ChatTransportError | null;
}>;

const INITIAL_STATE: AccountSuggestionsState = {
  status: "loading",
  suggestions: [],
  failure: null,
};

export const loadAccountSuggestions = async (): Promise<ReadonlyArray<AccountMentionSuggestion>> => {
  const response = await awaitChatResponse(fetch("/api/account-suggestions", {
    method: "GET",
    cache: "no-store",
  }));
  if (!response.ok) {
    throw await readChatHttpError(response, (body) =>
      `Account suggestions request failed with status ${response.status}: ${body}`);
  }

  const payload = await readChatJsonResponse(response);
  const parsed = accountSuggestionsSchema.safeParse(payload);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`)
      .join("; ");
    throw new ChatTransportError(
      `Invalid account suggestions response: ${details}`,
      chatResponseFailureDetails(response, "decode", "invalid-response"),
      { cause: parsed.error },
    );
  }

  return parsed.data;
};

export const useAccountSuggestions = (): Readonly<{
  state: AccountSuggestionsState;
  refresh: () => void;
}> => {
  const [state, setState] = useState<AccountSuggestionsState>(INITIAL_STATE);
  const requestRef = useRef<Promise<ReadonlyArray<AccountMentionSuggestion>> | null>(null);
  const requestSequenceRef = useRef<number>(0);

  // Only the newest request writes state; a refresh keeps the current list
  // visible until its response arrives.
  const trackRequest = useCallback((
    request: Promise<ReadonlyArray<AccountMentionSuggestion>>,
  ): void => {
    requestSequenceRef.current += 1;
    const sequence = requestSequenceRef.current;

    void request.then((suggestions): void => {
      if (sequence !== requestSequenceRef.current) return;
      setState({ status: "loaded", suggestions, failure: null });
    }).catch((error: unknown): void => {
      if (sequence !== requestSequenceRef.current) return;
      setState({
        status: "error",
        suggestions: [],
        failure: error instanceof ChatTransportError ? error : null,
      });
    });
  }, []);

  useEffect(() => {
    const request = requestRef.current ?? loadAccountSuggestions();
    requestRef.current = request;
    trackRequest(request);

    return () => {
      // Discards every in-flight response after unmount.
      requestSequenceRef.current += 1;
    };
  }, [trackRequest]);

  const refresh = useCallback((): void => {
    trackRequest(loadAccountSuggestions());
  }, [trackRequest]);

  return { state, refresh };
};
