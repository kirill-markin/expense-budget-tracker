import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// The ECS task role is granted object actions on this prefix only (the same
// value lives in infra/aws/lib/chat-files-bucket.ts), so every key the app
// mints must come from buildChatFileObjectKey.
const CHAT_FILES_OBJECT_PREFIX = "sessions/";

export const buildChatFileObjectKey = (sessionId: string, fileId: string): string =>
  `${CHAT_FILES_OBJECT_PREFIX}${sessionId}/${fileId}`;

const buildSessionObjectPrefix = (sessionId: string): string =>
  `${CHAT_FILES_OBJECT_PREFIX}${sessionId}/`;

// S3 DeleteObjects takes at most this many keys per request.
const MAX_DELETE_OBJECTS_BATCH_SIZE = 1000;

export const splitObjectKeysIntoDeleteBatches = (
  objectKeys: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> => {
  const batches: Array<ReadonlyArray<string>> = [];
  for (
    let batchStart = 0;
    batchStart < objectKeys.length;
    batchStart += MAX_DELETE_OBJECTS_BATCH_SIZE
  ) {
    batches.push(objectKeys.slice(batchStart, batchStart + MAX_DELETE_OBJECTS_BATCH_SIZE));
  }

  return batches;
};

/**
 * The keys one batch request failed to remove. S3 still deletes every other key
 * of the request, so a caller reporting what it reclaimed must subtract these.
 */
export class ChatFileObjectBatchDeleteError extends Error {
  public readonly failedObjectKeys: ReadonlyArray<string>;

  public constructor(message: string, failedObjectKeys: ReadonlyArray<string>) {
    super(message);
    this.name = "ChatFileObjectBatchDeleteError";
    this.failedObjectKeys = failedObjectKeys;
  }
}

const requireChatFileObjectKey = (objectKey: string): string => {
  if (!objectKey.startsWith(CHAT_FILES_OBJECT_PREFIX)) {
    throw new Error(
      `Chat file object key must come from buildChatFileObjectKey and start with "${CHAT_FILES_OBJECT_PREFIX}", got "${objectKey}"`,
    );
  }

  return objectKey;
};

// Protocol ceiling only: SigV4 caps a query-string pre-sign at seven days.
// Callers pass short expiries, because a URL cannot outlive the credentials
// that signed it.
const MAX_PRESIGN_EXPIRES_IN_SECONDS = 604800;

const requirePresignExpiry = (expiresInSeconds: number): number => {
  if (
    !Number.isInteger(expiresInSeconds)
    || expiresInSeconds < 1
    || expiresInSeconds > MAX_PRESIGN_EXPIRES_IN_SECONDS
  ) {
    throw new Error(
      `Pre-signed URL expiry must be a whole number of seconds between 1 and ${MAX_PRESIGN_EXPIRES_IN_SECONDS}, got ${expiresInSeconds}`,
    );
  }

  return expiresInSeconds;
};

const MISSING_OBJECT_ERROR_NAMES: ReadonlySet<string> = new Set(["NotFound", "NoSuchKey"]);

/**
 * A head or read of an object that is not there. The NotFound class only
 * answers for errors thrown by the very @aws-sdk/client-s3 copy this module
 * imports, so the error name is accepted beside it. A bare 404 is deliberately
 * not enough: NoSuchBucket is a 404 too, and reporting a misconfigured
 * CHAT_FILES_BUCKET as an absent upload would turn an infrastructure fault
 * into a caller-shaped answer on every request.
 */
const isMissingObjectError = (error: unknown): boolean => {
  if (error instanceof NotFound) {
    return true;
  }

  return typeof error === "object"
    && error !== null
    && "name" in error
    && typeof error.name === "string"
    && MISSING_OBJECT_ERROR_NAMES.has(error.name);
};

// encodeURIComponent leaves "'", "(", ")", "!" and "*" raw, and the first four
// are not RFC 8187 attr-char, so they are percent-encoded here. RFC 6266 also
// asks for an ASCII filename beside filename* for parsers that ignore the
// extended form.
const buildAttachmentDisposition = (downloadFileName: string): string => {
  if (downloadFileName === "") {
    throw new Error("Pre-signed download file name must not be empty");
  }

  const asciiFileName = downloadFileName.replace(/[^\x20-\x7E]|["\\]/g, "_");
  const extendedFileName = encodeURIComponent(downloadFileName).replace(
    /['()!*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `attachment; filename="${asciiFileName}"; filename*=UTF-8''${extendedFileName}`;
};

export type ChatFilesObjectStoreConfig = Readonly<{
  bucket: string;
  region: string;
  // Set only for S3-compatible services in self-hosted deployments; null means AWS S3.
  endpoint: string | null;
  forcePathStyle: boolean;
}>;

const requireEnvValue = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} environment variable is not set`);
  }

  return value;
};

const readOptionalEnvValue = (name: string): string | null => {
  const value = process.env[name];
  return value === undefined || value === "" ? null : value;
};

const readBooleanEnvValue = (name: string): boolean => {
  const value = readOptionalEnvValue(name);
  if (value === null) {
    return false;
  }

  if (value !== "true" && value !== "false") {
    throw new Error(`${name} must be "true" or "false", got "${value}"`);
  }

  return value === "true";
};

export const readChatFilesObjectStoreConfig = (): ChatFilesObjectStoreConfig => ({
  bucket: requireEnvValue("CHAT_FILES_BUCKET"),
  region: requireEnvValue("CHAT_FILES_S3_REGION"),
  endpoint: readOptionalEnvValue("CHAT_FILES_S3_ENDPOINT"),
  forcePathStyle: readBooleanEnvValue("CHAT_FILES_S3_FORCE_PATH_STYLE"),
});

/**
 * The only place the app talks to object storage.
 *
 * Takes an endpoint and a path-style switch from configuration so the same code
 * serves AWS S3 and the S3-compatible service a self-hosted deployment runs.
 */
export class ChatFilesObjectStore {
  private readonly bucket: string;

  private readonly client: S3Client;

  constructor(config: ChatFilesObjectStoreConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      // Keep this. The SDK default, WHEN_SUPPORTED, adds a checksum to every
      // PutObject - including the ones this module only pre-signs, which carry
      // no body at mint time. It therefore signed x-amz-checksum-crc32 of an
      // empty body (AAAAAA==) and x-amz-sdk-checksum-algorithm into the query
      // string, and the upload still succeeded only because S3 chooses to
      // ignore a wrong checksum delivered that way. WHEN_REQUIRED mints the
      // seven SigV4 parameters plus the SDK's x-id marker, and nothing else. A
      // body-verified digest is a separate decision and must be signed as a
      // header, not hoisted into the query, to be enforced at all.
      //
      // The option sits on the client, so it reaches every call this module
      // makes, not only the pre-signed ones. writeObject loses an
      // x-amz-checksum-crc32 it used to compute correctly, which is benign
      // because SigV4 still signs x-amz-content-sha256 over the body it sends.
      // deleteObjectBatch keeps its checksum, because DeleteObjects requires
      // one and that requirement is an independent condition this option does
      // not relax.
      requestChecksumCalculation: "WHEN_REQUIRED",
      ...(config.endpoint === null ? {} : { endpoint: config.endpoint }),
    });
  }

  async presignGetUrl(
    objectKey: string,
    downloadFileName: string,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: requireChatFileObjectKey(objectKey),
        // Stored content types come from the uploader, so the response must
        // force a download: otherwise an object saved as text/html or
        // image/svg+xml executes as a document on the bucket's own origin.
        ResponseContentDisposition: buildAttachmentDisposition(downloadFileName),
        // Preserve stored bytes: uploader-controlled encoding must not trigger
        // HTTP decompression before the sandbox checks size and integrity.
        ResponseContentEncoding: "identity",
      }),
      { expiresIn: requirePresignExpiry(expiresInSeconds) },
    );
  }

  /**
   * Signed upload URL for exactly one object of exactly one size: content-type
   * and content-length are part of the signature, so the holder cannot store a
   * body larger than the size the app accepted, and cannot relabel it.
   */
  async presignPutUrl(
    objectKey: string,
    mediaType: string,
    sizeBytes: number,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: requireChatFileObjectKey(objectKey),
        ContentType: mediaType,
        ContentLength: sizeBytes,
      }),
      {
        expiresIn: requirePresignExpiry(expiresInSeconds),
        signableHeaders: new Set(["content-length", "content-type"]),
      },
    );
  }

  /**
   * Signed upload URL for a sandbox write slot, whose size nobody knows yet.
   *
   * A pre-signed PUT signs the headers it is minted with, and the slot is
   * minted before the command that fills it has run, so content-length cannot
   * be part of the signature the way presignPutUrl makes it for a browser
   * upload whose size the app already accepted. The ceiling on what a slot may
   * receive is therefore enforced by the sandbox, which refuses to save a file
   * past SANDBOX_FILE_MAX_BYTES and names it in a note instead; this URL only
   * binds the bucket, the key, the method and the content type.
   */
  async presignWorkFileUploadUrl(
    objectKey: string,
    mediaType: string,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: requireChatFileObjectKey(objectKey),
        ContentType: mediaType,
      }),
      {
        expiresIn: requirePresignExpiry(expiresInSeconds),
        signableHeaders: new Set(["content-type"]),
      },
    );
  }

  /**
   * Size of a stored object, or null when it does not exist: an upload the
   * browser never completed is an expected state, not a failure.
   */
  async headObjectSize(objectKey: string): Promise<number | null> {
    const key = requireChatFileObjectKey(objectKey);
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (response.ContentLength === undefined) {
        throw new Error(`Object head returned no size, bucket=${this.bucket}, key=${key}`);
      }

      return response.ContentLength;
    } catch (error) {
      if (isMissingObjectError(error)) {
        return null;
      }

      throw error;
    }
  }

  /**
   * Bytes of a stored object, or null when it does not exist.
   *
   * Null rather than a raised error, for the same reason headObjectSize answers
   * that way: a chat_files row whose object is gone is a caller-shaped state,
   * not an operator-shaped one. Raising instead reached handleRoute's
   * `action: "error"` log, which infra/aws/lib/monitoring.ts pages on for a
   * single record - so one stale row would page the on-call while the caller
   * had a perfectly good answer to give the model.
   */
  async readObjectBytes(objectKey: string): Promise<Uint8Array | null> {
    const key = requireChatFileObjectKey(objectKey);
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (response.Body === undefined) {
        throw new Error(`Object read returned no body, bucket=${this.bucket}, key=${key}`);
      }

      return await response.Body.transformToByteArray();
    } catch (error) {
      if (isMissingObjectError(error)) {
        return null;
      }

      throw error;
    }
  }

  /**
   * Store bytes the app itself holds, under a key it minted.
   *
   * Every other write to this bucket is a pre-signed PUT someone else performs;
   * this is for the one body the app has in memory, the spilled output of a
   * command that overran the model's character budget.
   */
  async writeObject(
    objectKey: string,
    mediaType: string,
    content: Uint8Array,
  ): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: requireChatFileObjectKey(objectKey),
      ContentType: mediaType,
      ContentLength: content.byteLength,
      Body: content,
    }));
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: requireChatFileObjectKey(objectKey) }),
    );
  }

  /**
   * Every key stored under one session's prefix, including an object whose
   * chat_files row was already removed or never written.
   */
  async listSessionObjectKeys(sessionId: string, abortSignal?: AbortSignal): Promise<ReadonlyArray<string>> {
    const prefix = buildSessionObjectPrefix(sessionId);
    const objectKeys: Array<string> = [];
    let continuationToken: string | undefined;

    do {
      const response = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }), { abortSignal });
      for (const storedObject of response.Contents ?? []) {
        if (storedObject.Key === undefined) {
          throw new Error(
            `Object listing returned an entry without a key, bucket=${this.bucket}, prefix=${prefix}`,
          );
        }

        objectKeys.push(storedObject.Key);
      }
      if (response.IsTruncated === true && response.NextContinuationToken === undefined) {
        throw new Error(
          `Object listing reported more results without a continuation token, bucket=${this.bucket}, prefix=${prefix}, listedCount=${objectKeys.length}`,
        );
      }

      continuationToken = response.IsTruncated === true
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken !== undefined);

    return objectKeys;
  }

  /** One request, so a caller knows exactly which keys a failure left behind. */
  async deleteObjectBatch(objectKeys: ReadonlyArray<string>, abortSignal?: AbortSignal): Promise<void> {
    if (objectKeys.length === 0 || objectKeys.length > MAX_DELETE_OBJECTS_BATCH_SIZE) {
      throw new Error(
        `Object batch delete takes between 1 and ${MAX_DELETE_OBJECTS_BATCH_SIZE} keys, got ${objectKeys.length}`,
      );
    }

    const response = await this.client.send(new DeleteObjectsCommand({
      Bucket: this.bucket,
      Delete: {
        Objects: objectKeys.map((objectKey) => ({ Key: requireChatFileObjectKey(objectKey) })),
        // Only the failures come back; a successful key needs no echo.
        Quiet: true,
      },
    }), { abortSignal });
    const failures = response.Errors ?? [];
    if (failures.length > 0) {
      const failureDetails = failures
        .map((failure) => `${failure.Key ?? "<unknown key>"}=${failure.Code ?? "<no code>"}`)
        .join(", ");
      throw new ChatFileObjectBatchDeleteError(
        `Object batch delete failed, bucket=${this.bucket}, failedCount=${failures.length}, failures=${failureDetails}`,
        failures.map((failure) => failure.Key ?? "<unknown key>"),
      );
    }
  }
}

let objectStore: ChatFilesObjectStore | null = null;

export const getChatFilesObjectStore = (): ChatFilesObjectStore => {
  if (objectStore !== null) {
    return objectStore;
  }

  objectStore = new ChatFilesObjectStore(readChatFilesObjectStoreConfig());
  return objectStore;
};

/**
 * Null when the deployment stores no chat files at all: CHAT_FILES_* is set by
 * the AWS stack only, so local Docker and the self-hosted stack hold no object
 * for a caller that merely reclaims them. Any surface that mints or reads a key
 * must keep using getChatFilesObjectStore() and fail without a bucket.
 */
export const getChatFilesObjectStoreIfConfigured = (): ChatFilesObjectStore | null => {
  if (readOptionalEnvValue("CHAT_FILES_BUCKET") === null) {
    return null;
  }

  return getChatFilesObjectStore();
};

/**
 * Bytes of one stored chat file, or null where there are none to read: this
 * deployment holds no bucket, or the bucket holds no such object.
 *
 * Null rather than a thrown configuration error for the first case, because a
 * deployment with no bucket owns no chat file either - so whatever named the
 * object has already answered, and this is that ordering made explicit rather
 * than relied on.
 */
export const readChatFileObjectBytesIfConfigured = async (
  objectKey: string,
): Promise<Uint8Array | null> => {
  const store = getChatFilesObjectStoreIfConfigured();

  return store === null ? null : await store.readObjectBytes(objectKey);
};

/**
 * How many days a stored chat file object lives, or null when nothing expires
 * one.
 *
 * Set by the AWS stack from the very number its bucket's lifecycle rule uses
 * (CHAT_FILES_EXPIRATION_DAYS in infra/aws/lib/chat-files-bucket.ts), because
 * only the deployment knows it: nothing in the API tells a client when an
 * object will be deleted. Absent rather than defaulted, deliberately - a
 * self-hosted bucket reached through CHAT_FILES_S3_ENDPOINT has no lifecycle
 * rule and loses no object, so a default would make every caller claim an
 * expiry that never happens there.
 */
export const readChatFilesObjectLifetimeDays = (): number | null => {
  const value = readOptionalEnvValue("CHAT_FILES_EXPIRATION_DAYS");
  if (value === null) {
    return null;
  }

  const days = Number(value);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(
      `CHAT_FILES_EXPIRATION_DAYS must be a whole number of days above zero, got "${value}"`,
    );
  }

  return days;
};
