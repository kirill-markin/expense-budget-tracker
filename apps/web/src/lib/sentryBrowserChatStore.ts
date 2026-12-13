import { sanitizeStoredChatRequestEnvelope, type SentryReleaseMetadata } from "@expense-budget-tracker/sentry-policy";
import { parseEnvelope, serializeEnvelope, type Envelope, type OfflineStore } from "@sentry/core";

const DATABASE = "nentaf-sentry-chat-requests";
const STORE = "queue";
const MAX_QUEUE_SIZE = 30;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readStoredEnvelope(value: string | Uint8Array, metadata: SentryReleaseMetadata): Envelope | null {
  try {
    return sanitizeStoredChatRequestEnvelope(parseEnvelope(value), metadata);
  } catch {
    // Invalid records are disposable. Continue reading the queue in the same transaction.
    return null;
  }
}

export function createSentryBrowserChatStore(metadata: SentryReleaseMetadata): OfflineStore {
  let database: Promise<IDBDatabase> | undefined;

  async function transact<Result>(
    run: (store: IDBObjectStore, setResult: (result: Result) => void) => void,
  ): Promise<Result | undefined> {
    const db = await (database ??= openDatabase());
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      let result: Result | undefined;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
      run(transaction.objectStore(STORE), (value) => { result = value; });
    });
  }

  async function insert(envelope: Envelope, position: "front" | "back"): Promise<void> {
    const sanitized = sanitizeStoredChatRequestEnvelope(envelope, metadata);
    if (!sanitized) return;

    // The SDK treats browser storage as best effort when a write transaction fails.
    await transact<void>((store) => {
      const request = store.getAllKeys();
      request.onsuccess = () => {
        const keys = request.result.filter((key): key is number => typeof key === "number");
        if (request.result.length >= MAX_QUEUE_SIZE) return;
        const key = position === "front" ? Math.min(0, ...keys) - 1 : Math.max(0, ...keys) + 1;
        store.put(serializeEnvelope(sanitized), key);
      };
    }).catch(() => undefined);
  }

  return {
    push: (envelope) => insert(envelope, "back"),
    unshift: (envelope) => insert(envelope, "front"),
    shift: () => transact<Envelope>((store, setResult) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;

        const value: unknown = cursor.value;
        const envelope = typeof value === "string" || value instanceof Uint8Array ? readStoredEnvelope(value, metadata) : null;
        cursor.delete();
        if (envelope) setResult(envelope);
        else cursor.continue();
      };
    }).catch(() => undefined),
  };
}
