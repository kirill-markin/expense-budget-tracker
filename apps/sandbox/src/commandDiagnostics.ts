import { performance } from "node:perf_hooks";
import type { ChatSandboxCommandDiagnostics, ChatSandboxCommandPhase } from "./contract.js";
import type { ObjectTransferAttempt, SandboxObjectTransfer } from "./objects.js";

type PhaseTimings = Pick<ChatSandboxCommandDiagnostics, "setupMs" | "execution" | "workFinalization">;
type TransferCounts = NonNullable<ChatSandboxCommandDiagnostics["objectReads"]>;
type TransferDiagnostics = Readonly<{ objectReads: TransferCounts; objectWrites: TransferCounts }>;
type TransferKind = Parameters<ObjectTransferAttempt>[0];

export type CommandProgress = Readonly<{
  phase: ChatSandboxCommandPhase;
  diagnostics: PhaseTimings & TransferDiagnostics;
}>;

type CommandDiagnosticsRecorder = Readonly<{
  enter: (phase: ChatSandboxCommandPhase) => void;
  timings: () => PhaseTimings;
  transfers: () => TransferDiagnostics;
  observeTransfer: (transfer: SandboxObjectTransfer) => SandboxObjectTransfer;
  recordAttempt: ObjectTransferAttempt;
}>;

type PhaseTime = { durationMs: number; objectReadMs: number; objectWriteMs: number };

const emptyPhase = (): PhaseTime => ({ durationMs: 0, objectReadMs: 0, objectWriteMs: 0 });

const emptyTransfer = (): TransferCounts => ({
  started: 0,
  succeeded: 0,
  failed: 0,
  attempts: 0,
  retries: 0,
  succeededBytes: 0,
});

const inFlight = (counts: TransferCounts): boolean =>
  counts.started > counts.succeeded + counts.failed;

export const createCommandDiagnostics = (
  report: ((progress: CommandProgress) => void) | undefined,
): CommandDiagnosticsRecorder => {
  const counts: Record<TransferKind, TransferCounts> = { read: emptyTransfer(), write: emptyTransfer() };
  const phases: Partial<Record<ChatSandboxCommandPhase, PhaseTime>> = { setup: emptyPhase() };
  let phase: ChatSandboxCommandPhase = "setup";
  let sampledAt = performance.now();

  // Charge elapsed wall time once even if multiple transfers overlap.
  const sample = (): void => {
    const now = performance.now();
    const elapsed = now - sampledAt;
    sampledAt = now;
    const time = phases[phase];
    if (time !== undefined) {
      time.durationMs += elapsed;
      if (inFlight(counts.read)) time.objectReadMs += elapsed;
      if (inFlight(counts.write)) time.objectWriteMs += elapsed;
    }
  };

  const timings = (): PhaseTimings => ({
    setupMs: phases.setup && Math.round(phases.setup.durationMs),
    execution: phases.execution && {
      durationMs: Math.round(phases.execution.durationMs),
      objectReadMs: Math.round(phases.execution.objectReadMs),
    },
    workFinalization: phases.work_finalization && {
      durationMs: Math.round(phases.work_finalization.durationMs),
      objectReadMs: Math.round(phases.work_finalization.objectReadMs),
      objectWriteMs: Math.round(phases.work_finalization.objectWriteMs),
    },
  });
  const transfers = (): TransferDiagnostics => ({
    objectReads: { ...counts.read },
    objectWrites: { ...counts.write },
  });
  const publish = (): void => {
    report?.({ phase, diagnostics: { ...timings(), ...transfers() } });
  };

  const measureTransfer = async <T>(
    kind: TransferKind,
    transfer: () => Promise<T>,
    sizeOf: (result: T) => number,
  ): Promise<T> => {
    sample();
    const stats = counts[kind];
    stats.started += 1;
    publish();
    let bytes: number | undefined;
    try {
      const result = await transfer();
      bytes = sizeOf(result);
      return result;
    } finally {
      sample();
      if (bytes === undefined) {
        stats.failed += 1;
      } else {
        stats.succeeded += 1;
        stats.succeededBytes += bytes;
      }
      publish();
    }
  };

  publish();
  return {
    enter: (next): void => {
      sample();
      phase = next;
      phases[next] = emptyPhase();
      publish();
    },
    timings,
    transfers,
    observeTransfer: (transfer): SandboxObjectTransfer => ({
      readObject: (url) => measureTransfer("read", () => transfer.readObject(url), (body) => body.byteLength),
      writeObject: (url, mediaType, body) => measureTransfer(
        "write", () => transfer.writeObject(url, mediaType, body), () => body.byteLength,
      ),
    }),
    recordAttempt: (kind, attempt): void => {
      sample();
      const stats = counts[kind];
      stats.attempts += 1;
      if (attempt > 1) stats.retries += 1;
      publish();
    },
  };
};
