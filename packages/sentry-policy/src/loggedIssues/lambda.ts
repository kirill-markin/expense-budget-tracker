export const FX_PARTIAL_FAILURE_ISSUE = "backend.fx.partial_failure";

export const LAMBDA_LOGGED_ISSUES = [
  "backend.api.unavailable",
  "backend.api.deadline",
  "backend.api.mutation_outcome_unknown",
  "backend.mcp.unexpected",
  "backend.mcp.deadline",
  "backend.mcp.mutation_outcome_unknown",
  FX_PARTIAL_FAILURE_ISSUE,
] as const;
