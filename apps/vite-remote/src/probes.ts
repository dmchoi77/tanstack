import { createIsomorphicFn, createMiddleware, createServerOnlyFn } from "@tanstack/react-start";

// Server-only code, which the browser build and the remote's public SSR container leave out.
// The remote's server runs the middleware before `getRemoteGreeting`.
export const readRemoteProbe = createServerOnlyFn(() => "Vite remote server-only probe");
export const describeRemoteRuntime = createIsomorphicFn()
  .client(() => "browser")
  .server(() => "Vite remote isomorphic probe");
export const probeMiddleware = createMiddleware({ type: "function" }).server(({ next }) =>
  next({
    context: {
      probes: ["Vite remote middleware probe", readRemoteProbe(), describeRemoteRuntime()],
    },
  }),
);
