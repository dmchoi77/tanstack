import { createIsomorphicFn, createServerOnlyFn } from "@tanstack/react-start";

// Server-only code, which the browser build and the remote's public SSR container leave out.
export const readRemoteProbe = createServerOnlyFn(() => "Rsbuild remote server-only probe");
export const describeRemoteRuntime = createIsomorphicFn()
  .client(() => "browser")
  .server(() => "Rsbuild remote isomorphic probe");
