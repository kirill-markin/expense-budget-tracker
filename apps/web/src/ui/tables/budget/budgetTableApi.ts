import { fetchWithCsrf, MissingCsrfTokenError } from "@/lib/csrf";
import { DEMO_MODE_COOKIE } from "@/lib/demoCookies";
import { buildLiveDataUrl, fetchLiveData } from "@/lib/liveDataFetch";
import type {
  BudgetAdjustment,
  CreateBudgetAdjustmentParams,
  PatchBudgetAdjustmentParams,
} from "@/server/budget/budgetAdjustments";
import type { BudgetGridResult } from "@/server/budget/getBudgetGrid";
import { z } from "zod";

const hasCodePointLengthBetween = (
  value: string,
  minLength: number,
  maxLength: number,
): boolean => {
  const length = Array.from(value).length;
  return length >= minLength && length <= maxLength;
};

const budgetAdjustmentSchema: z.ZodType<BudgetAdjustment> = z.object({
  adjustmentId: z.string().refine((value): boolean => hasCodePointLengthBetween(value, 1, 200), {
    message: "must contain between 1 and 200 characters",
  }),
  month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/),
  direction: z.enum(["income", "spend"]),
  category: z.string().refine((value): boolean => hasCodePointLengthBetween(value, 1, 200), {
    message: "must contain between 1 and 200 characters",
  }),
  amount: z.number().safe().int(),
  note: z.string().refine((value): boolean => hasCodePointLengthBetween(value, 0, 2000), {
    message: "must contain at most 2000 characters",
  }).nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

const budgetAdjustmentUuidSchema = z.uuid();
const DEMO_BUDGET_ADJUSTMENT_MUTATION_LOCK = "demo-budget-adjustment-session-cookie-mutation";

const runBudgetAdjustmentMutation = <T>(
  mutation: () => Promise<T>,
): Promise<T> => {
  const isDemoMode = typeof document !== "undefined"
    && document.cookie.split(";").some((part): boolean =>
      part.trim() === `${DEMO_MODE_COOKIE}=true`);
  if (!isDemoMode) return mutation();

  if (typeof navigator === "undefined" || navigator.locks === undefined) {
    return Promise.reject(new BudgetDemoWebLocksUnavailableError(
      "Cannot mutate demo budget adjustments: this browser does not support the Web Locks API required to serialize changes across tabs",
    ));
  }
  return navigator.locks.request(
    DEMO_BUDGET_ADJUSTMENT_MUTATION_LOCK,
    mutation,
  );
};

export const parseBudgetAdjustmentUuid = (input: unknown, context: string): string => {
  const parsed = budgetAdjustmentUuidSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`${context} must be a UUID: ${parsed.error.message}`);
  }
  return parsed.data;
};

export const parseBudgetAdjustment = (input: unknown, context: string): BudgetAdjustment => {
  const parsed = budgetAdjustmentSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`${context} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
};

const deleteBudgetAdjustmentResponseSchema = z.object({ ok: z.literal(true) }).strict();

export type DeleteBudgetAdjustmentOutcome = "deleted" | "already-absent";

export class BudgetRequestError extends Error {}
class BudgetDemoWebLocksUnavailableError extends BudgetRequestError {}

const rethrowBudgetTransportError = (error: unknown): never => {
  if (error instanceof TypeError) {
    throw new BudgetRequestError(error.message, { cause: error });
  }
  throw error;
};

const fetchBudgetMutation = (input: string, init: RequestInit): Promise<Response> => {
  try {
    return fetchWithCsrf(input, init).catch(rethrowBudgetTransportError);
  } catch (error) {
    if (error instanceof MissingCsrfTokenError) {
      throw new BudgetRequestError(error.message, { cause: error });
    }
    throw error;
  }
};

export class BudgetAdjustmentApiError extends BudgetRequestError {
  public readonly status: number;
  public readonly responseBody: string;

  public constructor(operation: string, status: number, responseBody: string) {
    super(`${operation} failed: ${status} ${responseBody}`);
    this.name = "BudgetAdjustmentApiError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

const readJsonResponse = async <T>(
  response: Response,
  operation: string,
  schema: z.ZodType<T>,
): Promise<T> => {
  const responseBody = await response.text().catch(rethrowBudgetTransportError);
  if (!response.ok) {
    throw new BudgetAdjustmentApiError(operation, response.status, responseBody);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(responseBody) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${operation} returned invalid JSON: ${reason}. Response body: ${responseBody}`);
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`${operation} returned an invalid response: ${parsed.error.message}. Response body: ${responseBody}`);
  }
  return parsed.data;
};

export const readBudgetAdjustmentResponse = async (
  response: Response,
  operation: string,
): Promise<BudgetAdjustment> =>
  readJsonResponse(response, operation, budgetAdjustmentSchema);

export const readBudgetAdjustmentCreateResponse = async (
  response: Response,
  params: CreateBudgetAdjustmentParams,
): Promise<BudgetAdjustment> => {
  const adjustment = await readBudgetAdjustmentResponse(
    response,
    `Budget adjustment ${params.adjustmentId} create`,
  );
  if (adjustment.adjustmentId !== params.adjustmentId) {
    throw new Error(
      `Budget adjustment create response id "${adjustment.adjustmentId}" does not match requested id "${params.adjustmentId}"`,
    );
  }
  if (adjustment.direction !== params.direction) {
    throw new Error(
      `Budget adjustment create response changed immutable direction for "${params.adjustmentId}" from ${params.direction} to ${adjustment.direction}`,
    );
  }
  return adjustment;
};

export const serializeBudgetAdjustmentCreateParams = (
  params: CreateBudgetAdjustmentParams,
): string => JSON.stringify({
  adjustmentId: parseBudgetAdjustmentUuid(
    params.adjustmentId,
    "Budget adjustment create adjustmentId",
  ),
  month: params.month,
  direction: params.direction,
  category: params.category,
  amount: params.amount,
  note: params.note,
});

/**
 * Reads the budget grid for the current client-visible range.
 *
 * The refresh token keeps this client-side read aligned with the latest
 * server-rendered route refresh without resetting the current month window.
 */
export const fetchBudgetRange = async (
  monthFrom: string,
  monthTo: string,
  planFrom: string,
  actualTo: string,
  refreshToken: string,
  signal: AbortSignal,
): Promise<BudgetGridResult> => {
  const params = new URLSearchParams({
    monthFrom,
    monthTo,
    planFrom,
    actualTo,
  });
  const url = buildLiveDataUrl("/api/budget-grid", params, refreshToken);
  const response = await fetchLiveData(url, { signal }).catch(rethrowBudgetTransportError);
  if (!response.ok) {
    const responseBody = await response.text().catch(rethrowBudgetTransportError);
    throw new BudgetRequestError(`Budget API error: ${response.status} ${responseBody}`);
  }
  return response.json().catch(rethrowBudgetTransportError) as Promise<BudgetGridResult>;
};

export const postBudgetPlan = async (params: {
  month: string;
  direction: string;
  category: string;
  kind: "base";
  plannedValue: number;
}): Promise<void> => {
  const response = await fetchBudgetMutation("/api/budget-plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!response.ok) {
    const responseBody = await response.text().catch(rethrowBudgetTransportError);
    throw new BudgetRequestError(`Budget plan update failed: ${response.status} ${responseBody}`);
  }
};

export const postBudgetPlanFill = async (params: {
  fromMonth: string;
  direction: string;
  category: string;
  baseValue: number;
}): Promise<void> => {
  const response = await fetchBudgetMutation("/api/budget-plan-fill", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!response.ok) {
    const responseBody = await response.text().catch(rethrowBudgetTransportError);
    throw new BudgetRequestError(`Budget plan fill failed: ${response.status} ${responseBody}`);
  }
};

export const createBudgetAdjustment = async (
  params: CreateBudgetAdjustmentParams,
): Promise<BudgetAdjustment> => runBudgetAdjustmentMutation(
  async (): Promise<BudgetAdjustment> => {
    const response = await fetchBudgetMutation("/api/budget-adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: serializeBudgetAdjustmentCreateParams(params),
    });
    return readBudgetAdjustmentCreateResponse(response, params);
  },
);

export const patchBudgetAdjustment = async (
  adjustmentId: string,
  params: PatchBudgetAdjustmentParams,
): Promise<BudgetAdjustment> => runBudgetAdjustmentMutation(
  async (): Promise<BudgetAdjustment> => {
    const response = await fetchBudgetMutation(`/api/budget-adjustments/${encodeURIComponent(adjustmentId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    return readBudgetAdjustmentResponse(response, `Budget adjustment ${adjustmentId} update`);
  },
);

export const readBudgetAdjustmentDeleteResponse = async (
  response: Response,
  adjustmentId: string,
): Promise<DeleteBudgetAdjustmentOutcome> => {
  if (response.status === 404) {
    return "already-absent";
  }
  await readJsonResponse(
    response,
    `Budget adjustment ${adjustmentId} delete`,
    deleteBudgetAdjustmentResponseSchema,
  );
  return "deleted";
};

export const deleteBudgetAdjustment = async (
  adjustmentId: string,
): Promise<DeleteBudgetAdjustmentOutcome> => runBudgetAdjustmentMutation(
  async (): Promise<DeleteBudgetAdjustmentOutcome> => {
    const response = await fetchBudgetMutation(`/api/budget-adjustments/${encodeURIComponent(adjustmentId)}`, {
      method: "DELETE",
    });
    return readBudgetAdjustmentDeleteResponse(response, adjustmentId);
  },
);
