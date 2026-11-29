import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import type { SqlApiLoggingDependencies } from "./logger.js";
import { createMachineApiHandler } from "./machineApi.js";

const machineApiHandler = createMachineApiHandler({});

export const handler = async (
  event: APIGatewayProxyEvent,
  _context?: unknown,
  reporting?: Pick<SqlApiLoggingDependencies, "canCaptureLoggedIssue">,
): Promise<APIGatewayProxyResult> => reporting?.canCaptureLoggedIssue
  ? createMachineApiHandler(reporting)(event)
  : machineApiHandler(event);
