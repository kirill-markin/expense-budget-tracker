export type SentryArtifact = Readonly<{
  codeFile: string;
  aliases?: readonly string[];
  // A synthetic codeFile can identify an output frame without being a trusted runtime path.
  aliasesOnly?: true;
  debugId?: string;
}>;

// Return an immutable snapshot derived from the deployed build or loaded code, independent of the event.
export type SentryArtifactInventory = () => readonly SentryArtifact[];

type StackArtifact = Pick<SentryArtifact, "codeFile" | "debugId" | "aliasesOnly">;
export type StackArtifactLookup = ReadonlyMap<string, StackArtifact>;

const CODE_PATH_PATTERN = /^(?:[a-z0-9_.@~()[\]$-]+\/)*[a-z0-9_.@~()[\]$-]+\.(?:[cm]?js|jsx|tsx?)$/iu;
const DEBUG_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const APP_PREFIX = "app:///";

function stackPathKey(filename: string | undefined): string | undefined {
  if (typeof filename !== "string" || filename.length > 512 || /[\u0000-\u001f\u007f\\]/u.test(filename)) return undefined;
  const path: string = filename.split(/[?#]/u, 1)[0];
  if (!path) return undefined;
  return path.startsWith("file:///") ? path.slice("file://".length) : path;
}

function isCanonicalCodeFile(codeFile: string): boolean {
  if (stackPathKey(codeFile) !== codeFile) return false;
  if (codeFile === "/var/task/index.mjs") return true;
  const path: string = codeFile.startsWith(APP_PREFIX) ? codeFile.slice(APP_PREFIX.length) : codeFile;
  return CODE_PATH_PATTERN.test(path) && !path.split("/").some((segment: string) => segment === "." || segment === "..");
}

function compileStackArtifacts(inventory: readonly SentryArtifact[]): StackArtifactLookup {
  const lookup: Map<string, StackArtifact> = new Map();
  for (const [index, artifact] of inventory.entries()) {
    if (!artifact || typeof artifact.codeFile !== "string" || !isCanonicalCodeFile(artifact.codeFile)) {
      throw new Error(`Invalid Sentry artifact codeFile at index ${index}: use a canonical code path without a URL origin or suffix.`);
    }
    const { codeFile, debugId, aliases, aliasesOnly } = artifact;
    if (debugId !== undefined && (typeof debugId !== "string" || !DEBUG_ID_PATTERN.test(debugId))) {
      throw new Error(`Invalid Sentry artifact debugId at index ${index}: use the Debug ID UUID from the build.`);
    }
    if (aliases !== undefined && !Array.isArray(aliases)) {
      throw new Error(`Invalid Sentry artifact aliases at index ${index}: use an array of exact runtime paths.`);
    }

    const entry: StackArtifact = { codeFile, debugId, aliasesOnly };
    for (const alias of [codeFile, ...(aliases ?? [])]) {
      const key: string | undefined = stackPathKey(alias);
      if (!key || /[?#]/u.test(alias)) {
        throw new Error(`Invalid Sentry artifact alias at index ${index}: use an exact code path without a query or fragment.`);
      }
      const existing: StackArtifact | undefined = lookup.get(key);
      if (existing && existing !== entry) {
        throw new Error(`Conflicting Sentry artifact path at index ${index}: assign each code path to a single artifact.`);
      }
      lookup.set(key, entry);
    }
  }
  return lookup;
}

export function createStackArtifactLookup(readInventory: SentryArtifactInventory): () => StackArtifactLookup {
  if (typeof readInventory !== "function") throw new Error("Sentry artifact inventory must provide a build snapshot.");

  let previous: readonly SentryArtifact[] | undefined;
  let lookup: StackArtifactLookup = new Map();
  return (): StackArtifactLookup => {
    const inventory: readonly SentryArtifact[] = readInventory();
    if (!Array.isArray(inventory)) throw new Error("Sentry artifact inventory must return an array of deployed artifacts.");
    if (inventory !== previous) {
      lookup = compileStackArtifacts(inventory);
      previous = inventory;
    }
    return lookup;
  };
}

export function findStackArtifact(lookup: StackArtifactLookup, filename: string | undefined): StackArtifact | undefined {
  const key: string | undefined = stackPathKey(filename);
  const artifact: StackArtifact | undefined = key ? lookup.get(key) : undefined;
  return artifact?.aliasesOnly && key === artifact.codeFile ? undefined : artifact;
}
