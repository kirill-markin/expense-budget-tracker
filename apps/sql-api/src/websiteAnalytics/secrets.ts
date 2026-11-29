import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const SECRET_CACHE_MS = 60_000;
const client = new SecretsManagerClient({});

export const requireSetting = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (!value) throw new Error(`Website analytics requires ${name}`);
  return value;
};

export const loadSecretString = async (arn: string): Promise<string> => {
  const secret = await client.send(new GetSecretValueCommand({ SecretId: arn }), { abortSignal: AbortSignal.timeout(2_000) });
  if (!secret.SecretString) throw new Error("Website analytics requires a non-empty SecretString");
  return secret.SecretString;
};

export const createCachedSecret = <T>(arn: string, parse: (value: string) => T): (() => Promise<T>) => {
  let cache: Readonly<{ value: T; expiresMs: number }> | undefined;
  let inFlight: Promise<T> | undefined;

  return async (): Promise<T> => {
    if (cache !== undefined && Date.now() < cache.expiresMs) return cache.value;
    inFlight ??= loadSecretString(arn).then(parse).then((value) => {
      cache = { value, expiresMs: Date.now() + SECRET_CACHE_MS };
      return value;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };
};
