import { createServerFn } from "@tanstack/react-start";
import { remoteGreeting } from "./greeting.server";
import { probeMiddleware } from "./probes";

export { describeRemoteRuntime, readRemoteProbe } from "./probes";

// Runs on this remote's server only. Hosts that render the remote call it over HTTP: from
// the browser through the host, and from the host's server while it renders.
export const getRemoteGreeting = createServerFn({ method: "GET" })
  .middleware([probeMiddleware])
  .handler(async () => ({
    message: remoteGreeting,
  }));
