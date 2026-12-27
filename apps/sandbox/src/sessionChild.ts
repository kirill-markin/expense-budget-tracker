/**
 * The child side of one chat session's process.
 *
 * Every command of a session runs here, and the process is killed before a
 * different session's command is served, so no module scope, V8 heap, python
 * or sqlite worker is ever shared across sessions.
 */
import { runChatSandboxBash } from "./bashOperation.js";
import type { SandboxChildMessage as ChildMessage } from "./childProcess.js";
import type { CommandProgress } from "./commandDiagnostics.js";
import type { ChatSandboxBashRequest, ChatSandboxBashResponse } from "./contract.js";

/** Set on the forked process only, which is how the same file becomes the child's main. */
export const SANDBOX_CHILD_ENV_VAR = "CHAT_SANDBOX_SESSION_CHILD";

export type SandboxChildCommand = Readonly<{
  kind: "bash";
  request: ChatSandboxBashRequest;
  deadlineEpochMs: number;
}>;

export type SandboxChildMessage = ChildMessage<ChatSandboxBashResponse, CommandProgress>;

const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

export const startSandboxChild = (): void => {
  const channel = process.send?.bind(process);
  if (channel === undefined) {
    throw new Error(
      `${SANDBOX_CHILD_ENV_VAR} is set but this process has no IPC channel, so it cannot serve a chat session`,
    );
  }

  const send = (message: SandboxChildMessage): void => {
    channel(message);
  };

  // The parent sends one command at a time and waits for its answer, so there
  // is no queue to manage here.
  process.on("message", (message: SandboxChildCommand): void => {
    let finished = false;
    let lastPhase: CommandProgress["phase"] | undefined;
    let progressInFlight = false;
    let pendingProgress: CommandProgress | undefined;

    // Coalesce transfer updates under IPC backpressure. Phase boundaries are
    // sent immediately so a synchronous stall can still be attributed.
    const sendProgress = (): void => {
      if (finished || progressInFlight || pendingProgress === undefined || !process.connected) {
        return;
      }
      const progress = pendingProgress;
      pendingProgress = undefined;
      progressInFlight = true;
      channel({ kind: "progress", progress }, (error) => {
        progressInFlight = false;
        if (error === null) sendProgress();
      });
    };

    void runChatSandboxBash(message.request, message.deadlineEpochMs, (progress) => {
      if (finished || !process.connected) return;
      if (progress.phase !== lastPhase) {
        lastPhase = progress.phase;
        pendingProgress = undefined;
        channel({ kind: "progress", progress }, () => {});
        return;
      }
      pendingProgress = progress;
      sendProgress();
    }).then(
      (response) => {
        finished = true;
        send({ kind: "result", response });
      },
      (error: unknown) => {
        finished = true;
        send({ kind: "failure", error: describeError(error) });
      },
    );
  });

  send({ kind: "ready" });
};
