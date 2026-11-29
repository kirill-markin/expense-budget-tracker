export type SentryConfigInput = Readonly<{
  dsn: string | undefined;
  environment: string | undefined;
  release: string | undefined;
}>;

export type SentryReleaseMetadata = Readonly<{
  environment: string;
  release?: string;
}>;

export type SentryConfig = SentryReleaseMetadata & Readonly<{ dsn: string }>;

const DSN_PATTERN = /^https:\/\/[a-f0-9]{32}@[a-z0-9.-]+(?::\d{1,5})?(?:\/[a-z0-9_-]+)*\/[1-9]\d*$/iu;
const ENVIRONMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const RELEASE_PATTERN = /^[a-z0-9][a-z0-9._@+-]{0,199}$/iu;

function optionalMetadata(value: string | undefined, pattern: RegExp, name: string): string | undefined {
  const trimmed: string | undefined = typeof value === "string" ? value.trim() : undefined;
  if (value === undefined || trimmed === "") return undefined;
  if (!trimmed || !pattern.test(trimmed) || trimmed === "None") {
    throw new Error(`Invalid ${name}: use a short identifier without spaces or slashes.`);
  }
  return trimmed;
}

export function parseSentryReleaseMetadata(input: Partial<SentryReleaseMetadata>): SentryReleaseMetadata {
  const environment: string = optionalMetadata(input.environment, ENVIRONMENT_PATTERN, "SENTRY_ENVIRONMENT") ?? "production";
  const release: string | undefined = optionalMetadata(input.release, RELEASE_PATTERN, "SENTRY_RELEASE");
  return { environment, release };
}

function invalidDsn(): Error {
  return new Error("Invalid Sentry DSN: use an HTTPS project DSN containing a public key and project ID.");
}

export function parseSentryConfig(input: SentryConfigInput): SentryConfig | undefined {
  const dsn: string | undefined = input.dsn?.trim();
  if (!dsn) return undefined;
  if (!DSN_PATTERN.test(dsn)) throw invalidDsn();
  let parsedDsn: URL;
  try {
    parsedDsn = new URL(dsn);
  } catch {
    throw invalidDsn();
  }

  return { dsn: parsedDsn.href, ...parseSentryReleaseMetadata(input) };
}
