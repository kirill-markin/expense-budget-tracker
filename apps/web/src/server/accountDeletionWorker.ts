import {
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  CognitoIdentityProviderClient,
  UserNotFoundException,
} from "@aws-sdk/client-cognito-identity-provider";

import { getChatFilesObjectStore, splitObjectKeysIntoDeleteBatches } from "@/server/chatFiles/objectStore";
import { query } from "@/server/db/pool";
import { isAccountDeletionMigrationPending } from "@/server/accountDeletionStore";
import { log } from "@/server/logger";

type DeletionTask = Readonly<{
  leaseId: string;
  cognitoSubject: string | null;
  sessionId: string | null;
}>;

const POLL_INTERVAL_MS = 30_000;
const MAX_TASKS_PER_POLL = 20;
let workerStarted = false;
let cognitoClient: CognitoIdentityProviderClient | undefined;

const claimDeletionTask = async (): Promise<DeletionTask | null> => {
  const result = await query("SELECT * FROM auth.claim_account_deletion()", []);
  const row = result.rows[0];
  if (row === undefined) return null;
  const { lease_id: leaseId, cognito_subject: cognitoSubject, session_id: sessionId } = row;
  if (
    typeof leaseId !== "string"
    || !((typeof cognitoSubject === "string" && sessionId === null)
      || (cognitoSubject === null && typeof sessionId === "string"))
  ) {
    throw new Error("Account deletion worker received an invalid cleanup task");
  }
  return { leaseId, cognitoSubject, sessionId };
};

const deleteCognitoIdentity = async (subject: string): Promise<void> => {
  const region = process.env.COGNITO_REGION;
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  if (!region || !userPoolId) throw new Error("Account deletion requires a Cognito region and user pool");

  cognitoClient ??= new CognitoIdentityProviderClient({ region });
  const target = { UserPoolId: userPoolId, Username: subject };
  try {
    await cognitoClient.send(new AdminDisableUserCommand(target), { abortSignal: AbortSignal.timeout(15_000) });
    await cognitoClient.send(new AdminDeleteUserCommand(target), { abortSignal: AbortSignal.timeout(15_000) });
  } catch (error) {
    if (!(error instanceof UserNotFoundException)) throw error;
  }
};

const deleteSessionObjects = async (sessionId: string): Promise<void> => {
  if (sessionId === "" || sessionId.includes("/")) throw new Error("Invalid chat storage session ID");
  const store = getChatFilesObjectStore();
  const signal = AbortSignal.timeout(90_000);
  const keys = await store.listSessionObjectKeys(sessionId, signal);
  for (const batch of splitObjectKeysIntoDeleteBatches(keys)) {
    await store.deleteObjectBatch(batch, signal);
  }
};

const runDeletionPoll = async (): Promise<void> => {
  await query("SELECT auth.expire_account_deletion_markers()", []);
  for (let index = 0; index < MAX_TASKS_PER_POLL; index += 1) {
    const task = await claimDeletionTask();
    if (task === null) return;
    try {
      if (task.cognitoSubject !== null) {
        await deleteCognitoIdentity(task.cognitoSubject);
      } else if (task.sessionId !== null) {
        await deleteSessionObjects(task.sessionId);
      }
      await query("SELECT auth.complete_account_deletion_task($1)", [task.leaseId]);
    } catch (error) {
      // Lease expiry retries the task even if the process or external call failed.
      log({
        domain: "account-deletion",
        action: "error",
        task: task.cognitoSubject === null ? "files" : "identity",
        leaseId: task.leaseId,
        error: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
};

export const startAccountDeletionWorker = (): void => {
  if (workerStarted) return;
  workerStarted = true;
  const poll = async (): Promise<void> => {
    try {
      await runDeletionPoll();
    } catch (error) {
      if (!isAccountDeletionMigrationPending(error)) {
        log({
          domain: "auth", action: "error",
          error: `Account deletion queue poll failed: ${error instanceof Error ? error.name : "UnknownError"}`,
        });
      }
    } finally {
      setTimeout(() => { void poll(); }, POLL_INTERVAL_MS).unref();
    }
  };
  setTimeout(() => { void poll(); }, POLL_INTERVAL_MS).unref();
};
