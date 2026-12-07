import { createMiddleware } from "@tanstack/react-start";
import { describeRemoteRuntime, readRemoteProbe } from "./probes";

// Runs on the remote's server before `getRemoteGreeting`. TanStack Start's Rsbuild compiler
// cannot resolve a top-level `createMiddleware()` call in a module it compiles, so this one
// has no other TanStack Start functions.
export const probeMiddleware = createMiddleware({ type: "function" }).server(({ next }) =>
  next({
    context: {
      probes: ["Rsbuild remote middleware probe", readRemoteProbe(), describeRemoteRuntime()],
    },
  }),
);
