export type RemoteStylesheetRemoteConfig = {
  entry?: string;
  name?: string;
  alias?: string;
  external?: string | readonly string[];
  type?: string;
  internalName?: string;
  entryGlobalName?: string;
  shareScope?: string | string[];
  [key: string]: unknown;
};

export type RemoteStylesheetRemoteValue = string | readonly string[] | RemoteStylesheetRemoteConfig;

export type RemoteStylesheetRemotes =
  | Record<string, RemoteStylesheetRemoteValue>
  | readonly (
      | string
      | RemoteStylesheetRemoteConfig
      | Record<string, RemoteStylesheetRemoteValue>
    )[];

export type RemoteStylesheetRemoteInfo = {
  entry: string;
  name: string;
  alias?: string;
};

export type NormalizedRemote = {
  /** Every name a `remote/Expose` specifier can use for this remote. */
  aliases: string[];
  info: RemoteStylesheetRemoteInfo;
  /** The key the remote was configured under, when it had one. */
  key?: string;
};

const UNSUPPORTED_SHAPE = "Remote stylesheet remotes must use a supported Module Federation shape.";

/**
 * Normalizes the remote shapes Vite and Rspack accept: `name@entry` strings, `{ entry }`
 * and `{ external }` objects, entry lists, and arrays of any of them. The adapters and the
 * runtime resolver share this, so a build-time remote resolves the same way at run time.
 *
 * A remote with several entries resolves stylesheets from the first one: the others are
 * fallbacks for loading the container, and a manifest is fetched from a single location.
 */
export function normalizeRemoteStylesheetRemotes(remotes: unknown): NormalizedRemote[] {
  if (remotes == null) return [];
  if (Array.isArray(remotes)) {
    return remotes.flatMap((remote) => {
      if (typeof remote === "string" || isRemoteConfig(remote)) {
        return [normalizeRemote(undefined, remote)];
      }
      if (isRecord(remote)) return normalizeRecord(remote);
      throw new TypeError(UNSUPPORTED_SHAPE);
    });
  }
  if (!isRecord(remotes)) throw new TypeError(UNSUPPORTED_SHAPE);
  return normalizeRecord(remotes);
}

function normalizeRecord(remotes: Record<string, unknown>): NormalizedRemote[] {
  return Object.entries(remotes).map(([key, remote]) => normalizeRemote(key, remote));
}

function normalizeRemote(key: string | undefined, remote: unknown): NormalizedRemote {
  if (typeof remote === "string") {
    const parsed = parseNamedRemote(remote);
    const name = parsed?.name ?? key;
    if (!name) throw new TypeError(`A remote string must include a name: ${remote}`);
    return {
      aliases: uniqueStrings([key, name]),
      info: { alias: aliasFromKey(key, name), entry: parsed?.entry ?? remote, name },
      key,
    };
  }

  if (Array.isArray(remote)) {
    const first = firstString(remote);
    if (!first) throw new TypeError(`Remote "${key ?? "unknown"}" must define an entry.`);
    return normalizeRemote(key, first);
  }

  if (!isRecord(remote)) throw new TypeError(UNSUPPORTED_SHAPE);

  const source = typeof remote.entry === "string" ? remote.entry : firstString(remote.external);
  const parsed = source ? parseNamedRemote(source) : undefined;
  const name = (typeof remote.name === "string" ? remote.name : parsed?.name) ?? key;
  if (!name) throw new TypeError("A configured remote must have a name.");
  const entry = parsed?.entry ?? source;
  if (!entry) throw new TypeError(`Remote "${name}" must define an entry or external URL.`);
  const alias = typeof remote.alias === "string" ? remote.alias : undefined;
  return {
    aliases: uniqueStrings([key, name, parsed?.name, alias]),
    info: { alias: alias ?? aliasFromKey(key, name), entry, name },
    key,
  };
}

function aliasFromKey(key: string | undefined, name: string): string | undefined {
  return key !== name ? key : undefined;
}

function isRemoteConfig(value: unknown): value is RemoteStylesheetRemoteConfig {
  if (!isRecord(value)) return false;
  return (
    typeof value.entry === "string" ||
    typeof value.external === "string" ||
    Array.isArray(value.external) ||
    typeof value.name === "string" ||
    typeof value.alias === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  return value.find((item): item is string => typeof item === "string" && item !== "");
}

function parseNamedRemote(remote: string): { entry: string; name: string } | undefined {
  const match = /^([^/@]+)@(.+)$/.exec(remote);
  const name = match?.[1];
  const entry = match?.[2];
  if (!name || !entry || (!entry.includes("://") && !entry.startsWith("/"))) return undefined;
  return { entry, name };
}

function uniqueStrings(values: (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}
