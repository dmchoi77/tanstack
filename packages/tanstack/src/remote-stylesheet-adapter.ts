import { normalizeRemoteStylesheetRemotes } from "./remote-stylesheet-remotes";

export const REMOTE_STYLESHEET_RESOLVER_MODULE =
  "@module-federation/tanstack/remote-stylesheet-resolver";

export const RESOLVED_REMOTE_STYLESHEET_RESOLVER_MODULE = `\0${REMOTE_STYLESHEET_RESOLVER_MODULE}`;

/**
 * Generates the adapter-owned resolver module. The remote configuration is serialized at
 * build time so server and browser bundles use the same manifest identity policy without a
 * process-global federation runtime singleton.
 *
 * Only each remote's identity is serialized: its configured key, name, alias, and entry.
 * `publicRemotes`, when given, are the browser's remotes for a server bundle whose `remotes`
 * the browser cannot reach: stylesheet links then use the browser's manifest URLs.
 */
export function createRemoteStylesheetResolverModule(
  remotes: unknown,
  publicRemotes?: unknown,
): string {
  const options =
    publicRemotes === undefined ? "" : `, { publicRemotes: ${serializeRemotes(publicRemotes)} }`;

  return `import { createRemoteStylesheetResolver } from "@module-federation/tanstack/runtime";

export const resolveRemoteStylesheet = createRemoteStylesheetResolver(${serializeRemotes(remotes)}${options});
export default resolveRemoteStylesheet;
`;
}

function serializeRemotes(remotes: unknown): string {
  // A keyed remote stays keyed, so the key keeps resolving next to the name and alias.
  return JSON.stringify(
    normalizeRemoteStylesheetRemotes(remotes).map(({ info, key }) =>
      key === undefined ? info : { [key]: info },
    ),
  );
}
