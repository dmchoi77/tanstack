import { createElement, lazy, type ComponentProps, type ComponentType } from "react";
import { fetchRemoteJson, type RemoteFetchOptions } from "./remote-fetch";
import type { RemoteErrorCode } from "./remote-errors";
import {
  normalizeRemoteStylesheetRemotes,
  type RemoteStylesheetRemoteInfo,
  type RemoteStylesheetRemotes,
} from "./remote-stylesheet-remotes";

export { RemoteFetchError } from "./remote-fetch";
export { REMOTE_ERROR_CODES, REMOTE_ERROR_DESCRIPTIONS } from "./remote-errors";
export type { RemoteFetchOptions, RemoteErrorCode };
export type {
  RemoteStylesheetRemoteConfig,
  RemoteStylesheetRemoteInfo,
  RemoteStylesheetRemotes,
} from "./remote-stylesheet-remotes";

export type LazyRemoteOptions = {
  /** How long a failed load stays failed before a render tries again, in milliseconds. Defaults to 5 seconds. */
  retryAfterMs?: number;
};

export type LazyRemoteComponent<T extends ComponentType<any>> = ComponentType<ComponentProps<T>> & {
  /**
   * Loads the remote now and resolves with its module. Shares attempts, failures, and
   * `retryAfterMs` with rendering, so a loader and a render never load the remote twice.
   */
  preload(): Promise<{ default: T }>;
};

/**
 * `React.lazy` for remote modules. A component from `React.lazy` that fails to load stays
 * failed: on a server, every later request renders the same error, even once the remote
 * is back. This one loads again on the first render or `preload()` after `retryAfterMs`.
 *
 * Await `preload()` in the route loader of a server-rendered page. A component that has not
 * loaded yet suspends on its first render, and a streaming server then sends the remote's
 * markup in a hidden segment that only JavaScript reveals.
 *
 * ```tsx
 * const StatusCard = lazyRemote(() => import("remote/StatusCard"));
 *
 * export const Route = createFileRoute("/")({
 *   // An unavailable remote must not fail the route: an error boundary handles it.
 *   loader: () => StatusCard.preload().catch(() => null),
 *   component: () => <StatusCard />,
 * });
 * ```
 */
export function lazyRemote<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  { retryAfterMs = 5_000 }: LazyRemoteOptions = {},
): LazyRemoteComponent<T> {
  let loaded: { default: T } | undefined;
  let failedAt: number | undefined;
  let current: { Lazy: ComponentType<any>; promise: Promise<{ default: T }> } | undefined;

  const attempt = () => {
    // React renders again right after a load fails, to report the error. Waiting before a
    // new attempt keeps that render from starting another load.
    if (current && (failedAt === undefined || Date.now() - failedAt < retryAfterMs)) {
      return current;
    }
    failedAt = undefined;
    const promise = load().then(
      (module) => (loaded = module),
      (error: unknown) => {
        failedAt = Date.now();
        throw error;
      },
    );
    current = { Lazy: lazy(() => promise), promise };
    return current;
  };

  function RemoteComponent(props: ComponentProps<T>) {
    // Once loaded, render the module itself: a new React.lazy would suspend once more.
    return createElement(loaded ? loaded.default : attempt().Lazy, props);
  }
  RemoteComponent.preload = () => (loaded ? Promise.resolve(loaded) : attempt().promise);
  return RemoteComponent;
}

export type RemoteStylesheetOptions = RemoteFetchOptions & {
  /** How long a fetched manifest is reused, in milliseconds. Defaults to 30 seconds. */
  maxAgeMs?: number;
  /** Resolves a `remote/Expose` specifier to the manifest that declares its assets. */
  resolveRemote?: RemoteStylesheetResolver;
  /** Observes failures without converting a rejected stylesheet lookup into a success. */
  onError?: (error: unknown) => void | Promise<void>;
};

export type RemoteStylesheetTarget = {
  /** The manifest to fetch. On a server, this can be an address only the server reaches. */
  manifestUrl: string;
  expose: string;
  /**
   * The same manifest's URL as the browser reaches it, when that differs from
   * `manifestUrl`. Stylesheet URLs resolve against it instead, so links a server renders
   * work in the browser. The manifest is still fetched from, and cached by, `manifestUrl`.
   */
  publicManifestUrl?: string;
};

export type RemoteStylesheetResolver = (
  specifier: string,
) => RemoteStylesheetTarget | Promise<RemoteStylesheetTarget>;

export type RemoteStylesheetResolverOptions = {
  /**
   * Converts the configured remote entry into the manifest URL used for CSS metadata.
   * The default replaces the entry filename with `mf-manifest.json` unless the entry is
   * already a JSON manifest.
   */
  resolveManifestUrl?: (remote: RemoteStylesheetRemoteInfo) => string | Promise<string>;
  /**
   * The remotes as the browser loads them, when `remotes` are server addresses the browser
   * cannot reach. Each remote pairs with the public remote under the same key, otherwise
   * with the first one its key, name, or alias resolves to, and its stylesheets resolve
   * against that remote's manifest URL (`publicManifestUrl`). A remote without a public
   * counterpart resolves against its own manifest URL.
   */
  publicRemotes?: RemoteStylesheetRemotes;
};

export class RemoteStylesheetResolutionError extends Error {
  readonly specifier: string;

  constructor(message: string, specifier: string) {
    super(message);
    this.name = "RemoteStylesheetResolutionError";
    this.specifier = specifier;
  }
}

type CssAssets = { async?: string[]; sync?: string[] };

type RemoteManifest = {
  exposes?: Array<{ assets?: { css?: CssAssets }; name?: string; path?: string }>;
  metaData?: { publicPath?: string };
};

const manifests = new Map<string, ManifestCacheEntry>();
// A root-relative manifest URL, such as a remote the host proxies under its own origin, has
// no origin of its own, so its links resolve against this placeholder host. An `.invalid`
// name cannot be a real server's.
const PLACEHOLDER_HOST = "host.invalid";
let adapterResolver: Promise<RemoteStylesheetResolver> | undefined;

/**
 * Creates the adapter-owned part of stylesheet lookup. It accepts the object form used by
 * Vite and the `name@entry` string form used by Rsbuild, but does not inspect a global
 * federation singleton. The caller can provide the adapter's manifest policy when a direct
 * entry is not normalized to a sibling manifest by convention.
 */
export function createRemoteStylesheetResolver(
  remotes: RemoteStylesheetRemotes = {},
  { publicRemotes, resolveManifestUrl = defaultManifestUrl }: RemoteStylesheetResolverOptions = {},
): RemoteStylesheetResolver {
  const published = normalizeRemoteStylesheetRemotes(publicRemotes);
  const configured = normalizeRemoteStylesheetRemotes(remotes).map((remote) => ({
    ...remote,
    // For a specifier the browser does not resolve itself: the browser remote with the same
    // key, then the same name or alias.
    publicRemote:
      published.find(({ key }) => key !== undefined && key === remote.key) ??
      remote.aliases
        .map((name) => published.find(({ aliases }) => aliases.includes(name)))
        .find((match) => match !== undefined),
  }));

  return async (specifier) => {
    const { remoteName, expose } = splitRemoteSpecifier(specifier);
    const remote = configured.find(({ aliases }) => aliases.includes(remoteName));
    if (!remote) {
      throw new RemoteStylesheetResolutionError(
        `No configured remote matches "${remoteName}" in "${specifier}".`,
        specifier,
      );
    }

    const manifestUrl = await resolveManifestUrl(remote.info);
    if (!manifestUrl) {
      throw new RemoteStylesheetResolutionError(
        `Could not resolve a manifest URL for remote "${remote.info.name}".`,
        specifier,
      );
    }
    // The browser loads the specifier from the remote its remote name resolves to there.
    const publicRemote =
      published.find(({ aliases }) => aliases.includes(remoteName)) ?? remote.publicRemote;
    if (!publicRemote) return { expose, manifestUrl };

    // A browser remote known only in the browser, such as a `promise` or templated entry,
    // gives no URL to link from. Its links then come from the server's URL, as for a server
    // remote without a browser counterpart.
    const publicManifestUrl = await resolveManifestUrl(publicRemote.info);
    return publicManifestUrl && canLinkFrom(publicManifestUrl)
      ? { expose, manifestUrl, publicManifestUrl }
      : { expose, manifestUrl };
  };
}

/** Deduplicates stylesheet URLs while preserving their first declaration order. */
export function dedupeRemoteStylesheets(...groups: readonly (readonly string[])[]): string[] {
  return [...new Set(groups.flat())];
}

/**
 * Lists the stylesheets a remote's manifest declares for an exposed module, as absolute
 * URLs, or, when the browser reaches the remote through a root-relative entry such as
 * `/catalog/mf-manifest.json`, as root-relative or protocol-relative ones. Return them from a route loader
 * and render them in the route's `head`, so markup a remote rendered on the server is
 * styled before the remote's JavaScript loads.
 *
 * The `remote/Expose` form uses the active Vite or Rsbuild adapter resolver automatically.
 * Pass `resolveRemote` to override it, or use the explicit `(manifestUrl, expose)` form.
 *
 * Rejects when the manifest cannot be fetched or does not list `expose`.
 */
export async function getRemoteStylesheets(
  manifestUrl: string,
  expose: string,
  options?: RemoteStylesheetOptions,
): Promise<string[]>;
export async function getRemoteStylesheets(
  specifier: string,
  options?: RemoteStylesheetOptions,
): Promise<string[]>;
export async function getRemoteStylesheets(
  target: string,
  exposeOrOptions?: string | RemoteStylesheetOptions,
  explicitOptions?: RemoteStylesheetOptions,
): Promise<string[]> {
  const options =
    typeof exposeOrOptions === "string" ? (explicitOptions ?? {}) : (exposeOrOptions ?? {});

  try {
    const resolved =
      typeof exposeOrOptions === "string"
        ? { expose: exposeOrOptions, manifestUrl: target }
        : await (options.resolveRemote ?? (await loadAdapterResolver()))(target);

    if (!resolved) {
      throw new RemoteStylesheetResolutionError(
        `Resolving "${target}" requires the resolveRemote option.`,
        target,
      );
    }

    const linkFrom = resolved.publicManifestUrl || resolved.manifestUrl;
    if (!canLinkFrom(linkFrom)) {
      throw new RemoteStylesheetResolutionError(
        `Cannot link stylesheets from "${linkFrom}": a remote's manifest URL must be absolute ` +
          `or start with "/". A path-relative one depends on the page that loads it.`,
        target,
      );
    }

    const manifest = await fetchManifest(resolved.manifestUrl, options);
    const name = resolved.expose.replace(/^\.\//, "");
    const exposed = manifest.exposes?.find(
      (candidate) => candidate.path === resolved.expose || candidate.name === name,
    );
    if (!exposed) {
      throw new Error(`${resolved.manifestUrl} does not expose "${resolved.expose}".`);
    }

    // "auto" means the assets sit next to the manifest. The browser loads them, so they
    // resolve against the manifest URL the browser uses, not one only a server can reach.
    const publicPath = manifest.metaData?.publicPath;
    const assetBase = publicPath && publicPath !== "auto" ? publicPath : ".";
    const { async = [], sync = [] } = exposed.assets?.css ?? {};
    return dedupeRemoteStylesheets(sync, async).map((asset) =>
      stylesheetLink(linkFrom, assetBase, asset),
    );
  } catch (error) {
    try {
      const report = options.onError?.(error);
      if (report) void Promise.resolve(report).catch(() => undefined);
    } catch {
      // Reporting must never replace the original stylesheet failure.
    }
    throw error;
  }
}

/** Whether links resolve from `url` without the page: an absolute URL, or one starting with `/`. */
function canLinkFrom(url: string): boolean {
  if (/^[/\\]/.test(url)) return true;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a stylesheet the way the browser will. A root-relative manifest URL resolves
 * against the placeholder host under both `http:` and `https:`. Only a URL that names its
 * own scheme gives the same result for both, and only a protocol-relative one
 * (`//cdn.example/`) gives another host; anything else stays root-relative. The `http:`
 * parser also treats `\` as `/`, as the browser does.
 */
function stylesheetLink(manifestUrl: string, publicPath: string, asset: string): string {
  const resolve = (scheme: string) =>
    new URL(asset, new URL(publicPath, new URL(manifestUrl, `${scheme}//${PLACEHOLDER_HOST}/`)));
  const http = resolve("http:");
  const https = resolve("https:");
  if (http.href === https.href) return http.href;
  const path = `${http.pathname}${http.search}${http.hash}`;
  // Each scheme drops its own default port; the other keeps it.
  if (http.hostname !== PLACEHOLDER_HOST) return `//${http.port ? http.host : https.host}${path}`;
  // Like URL serialization, keep a path that starts with `//` from reading as a host.
  return path.startsWith("//") ? `/.${path}` : path;
}

async function loadAdapterResolver(): Promise<RemoteStylesheetResolver> {
  adapterResolver ??= import("@module-federation/tanstack/remote-stylesheet-resolver").then(
    ({ resolveRemoteStylesheet }) => resolveRemoteStylesheet,
  );
  return adapterResolver;
}

function splitRemoteSpecifier(specifier: string): { expose: string; remoteName: string } {
  const separator = specifier.indexOf("/");
  if (separator <= 0 || separator === specifier.length - 1) {
    throw new RemoteStylesheetResolutionError(
      `Expected a remote specifier in the form "remote/Expose", received "${specifier}".`,
      specifier,
    );
  }
  const remoteName = specifier.slice(0, separator);
  const rawExpose = specifier.slice(separator + 1);
  return {
    expose: rawExpose.startsWith(".") ? rawExpose : `./${rawExpose}`,
    remoteName,
  };
}

function defaultManifestUrl(remote: RemoteStylesheetRemoteInfo): string {
  // Only the path names the file: a query or hash can mention `.json` without being one.
  const suffixIndex = remote.entry.search(/[?#]/);
  const path = suffixIndex < 0 ? remote.entry : remote.entry.slice(0, suffixIndex);
  if (/\.json$/i.test(path)) return remote.entry;

  try {
    const url = new URL(remote.entry);
    url.pathname = url.pathname.replace(/[^/]*$/, "mf-manifest.json");
    return url.href;
  } catch {
    const suffix = suffixIndex < 0 ? "" : remote.entry.slice(suffixIndex);
    return `${path.replace(/[^/]*$/, "mf-manifest.json")}${suffix}`;
  }
}

interface ManifestCacheEntry {
  fetchedAt?: number;
  manifest: Promise<RemoteManifest>;
}

function fetchManifest(
  url: string,
  { maxAgeMs = 30_000, fetchTimeoutMs, fetchMaxBytes }: RemoteStylesheetOptions,
) {
  const cached = manifests.get(url);
  if (cached && (cached.fetchedAt === undefined || Date.now() - cached.fetchedAt < maxAgeMs)) {
    return cached.manifest;
  }

  const manifest = fetchRemoteJson<RemoteManifest>(url, { fetchTimeoutMs, fetchMaxBytes });
  const entry: ManifestCacheEntry = { manifest };
  manifests.set(url, entry);
  // A failed fetch is not reused: the next call retries.
  manifest.catch(() => {
    if (manifests.get(url) === entry) manifests.delete(url);
  });
  manifest.then(
    () => {
      if (manifests.get(url) === entry) entry.fetchedAt = Date.now();
    },
    () => undefined,
  );
  return manifest;
}
