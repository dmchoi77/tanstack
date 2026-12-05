// Build-time checks and compilation shared by the Rsbuild and Vite adapters for a remote's
// published server container, which ships with the browser assets and so must not contain
// server-only code.
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { remoteServerFunctionBase } from "./server-functions";

export const SERVER_CONTAINER_RPC = "@module-federation/tanstack/server-container-rpc";
export const SERVER_FN_BASE_DEFINE = "process.env.TSS_SERVER_FN_BASE";

const SERVER_FN_DEFINITION = /\bcreateServerFn\b/;
const SERVER_FN_CALLER = /\bcreateSsrRpc\b/;
// A compiled caller passes its function ID as a string literal.
const SERVER_FN_CALLER_CALL = /\bcreateSsrRpc\(\s*["'`]/;
const TANSTACK_PACKAGE = /[\\/]node_modules[\\/]@tanstack[\\/]/;
// TanStack Start's default import protection rules for the browser.
const SERVER_ONLY_FILE = /\.server\.[^\\/]*$/;
// Value imports and re-exports, static or dynamic. Rsbuild checks the module before
// TypeScript erases `import type`, and a mention in a comment or string imports nothing.
const SERVER_ONLY_IMPORT =
  /(?:\b(?:import|export)(?!\s+type\b)[\w\s{},*$]*?\bfrom\s*|\b(?:import|require)\s*\(?\s*)["'](@tanstack\/(?:react|solid|vue)-start\/server(?:-only)?)["']/;
const NODE_MODULES = /[\\/]node_modules[\\/]/;
// The factories whose server-side code TanStack Start's browser compile removes.
const CLIENT_COMPILED_KINDS = ["Middleware", "IsomorphicFn", "ServerOnlyFn"];
export const CLIENT_COMPILED_FACTORY = /createMiddleware|createIsomorphicFn|createServerOnlyFn/;
const CLIENT_COMPILED_FACTORY_NAME =
  /\b(?:createMiddleware|createIsomorphicFn|createServerOnlyFn)\b/;

/**
 * Returns the directory of the `@tanstack/start-plugin-core` used by the app's TanStack
 * Start. Its compiler hosts are not exported, so the adapters load them from there.
 */
export function resolveStartPluginCore(root: string): string {
  const appRequire = createRequire(join(root, "package.json"));
  const startRequire = createRequire(appRequire.resolve("@tanstack/react-start/package.json"));
  return dirname(startRequire.resolve("@tanstack/start-plugin-core/package.json"));
}

/**
 * Returns a check for each module compiled into a remote's server container. It throws when
 * the module still defines a server function, which would publish its handler, or when the
 * module calls server functions and the remote's server function base is not the one hosts
 * route to the remote.
 */
export function createServerContainerCheck({
  compilerLoaded,
  container,
  getServerFunctionBase,
  remoteName,
}: {
  compilerLoaded: boolean;
  container: string;
  getServerFunctionBase: () => unknown;
  remoteName: string;
}): (code: string, id: string) => void {
  const expectedBase = remoteServerFunctionBase(remoteName);
  let checkedBase = false;
  const checkServerFunctionBase = () => {
    if (checkedBase) return;
    const base = getServerFunctionBase();
    if (base !== JSON.stringify(expectedBase)) {
      throw new Error(
        `Remote "${remoteName}" exposes modules that call server functions, so hosts must ` +
          "be able to route those calls to its server. Set " +
          `tanstackStart({ serverFns: { base: "${expectedBase.slice(0, -1)}" } }) ` +
          `in the remote (its server function base is ${String(base)}).`,
      );
    }
    checkedBase = true;
  };

  return (code, id) => {
    if (TANSTACK_PACKAGE.test(id)) return;
    if (SERVER_FN_CALLER_CALL.test(code)) checkServerFunctionBase();
    if (!SERVER_FN_DEFINITION.test(code) || SERVER_FN_CALLER.test(code)) return;
    throw new Error(
      `${id} defines a server function that was not compiled for the remote's ` +
        `server container (${container}), which would publish its ` +
        "handler with the browser assets." +
        (compilerLoaded
          ? ""
          : " @module-federation/tanstack could not load TanStack Start's compiler " +
            "from @tanstack/start-plugin-core; this TanStack Start version is not " +
            "supported."),
    );
  };
}

/**
 * Returns a check for each module compiled into a remote's server container. TanStack
 * Start keeps `*.server.*` files and modules that import `@tanstack/<framework>-start/server`
 * or `/server-only` out of the browser build, but not out of the container, which is
 * published with it. The check throws, or calls `warn` in development, when such an app
 * module reaches the container. It runs after Start's compiler, so imports that only
 * `createServerFn` handlers use are gone by then.
 */
export function createServerOnlyModuleCheck({
  container,
  warn,
}: {
  container: string;
  warn?: (message: string) => void;
}): (code: string, id: string) => void {
  return (code, id) => {
    const path = id.replace(/\?.*$/, "");
    if (NODE_MODULES.test(path)) return;
    const specifier = SERVER_ONLY_IMPORT.exec(code)?.[1];
    if (!specifier && !SERVER_ONLY_FILE.test(path)) return;
    const message =
      `${path} ${specifier ? `imports ${specifier}` : "is a *.server.* file"}, so it is ` +
      `server-only, but it reaches the remote's server container (${container}), which is ` +
      "published with the browser assets. Call server-only code from createServerFn " +
      "handlers, which stay on the remote's server.";
    if (!warn) throw new Error(message);
    warn(message);
  };
}

/** The bundler's side of a {@link createContainerClientCompile} call. */
export interface ClientCompileHost {
  mode: "build" | "dev";
  /** Resolves an import to a module ID, or `null` when the bundler does not bundle it. */
  resolve(source: string, importer: string): Promise<string | null>;
  /** Reads a module that defines or re-exports a factory. */
  load(id: string): Promise<string>;
}

interface StartCompiler {
  // `map` is a Babel source map, which both bundlers accept.
  compile(options: {
    code: string;
    id: string;
    detectedKinds: Set<string>;
  }): Promise<{ code: string; map: null } | null>;
  ingestModule(options: { code: string; id: string }): unknown;
}

/**
 * Compiles each module of a remote's server container as TanStack Start compiles it for the
 * browser, with Start's own compiler, before Start's server compile turns server function
 * handlers into RPC callers: `createServerOnlyFn` functions throw, `createIsomorphicFn`
 * functions keep their `.client()` implementation, and `createMiddleware` drops `.server()`
 * and `.validator()`. Server functions are left to the server compile, and TanStack's own
 * packages to the server, where the container runs. When Start's compiler cannot be loaded, a
 * module that uses those factories stops the build. `reset` drops the compiler's module cache
 * before each (re)build.
 */
export async function createContainerClientCompile({
  container,
  envName,
  root,
}: {
  container: string;
  envName: string;
  root: string;
}) {
  let start:
    | {
        StartCompiler: new (options: object) => StartCompiler;
        detectKindsInCode: (code: string, env: "client") => Set<string>;
        getLookupConfigurationsForEnv: (env: "client", framework: "react") => unknown;
      }
    | undefined;
  try {
    const dir = join(resolveStartPluginCore(root), "dist/esm/start-compiler");
    const load = (file: string) => import(pathToFileURL(join(dir, file)).href);
    const loaded = { ...(await load("compiler.js")), ...(await load("config.js")) };
    const { StartCompiler, detectKindsInCode, getLookupConfigurationsForEnv } = loaded;
    const exports = [StartCompiler, detectKindsInCode, getLookupConfigurationsForEnv];
    if (exports.every((value) => typeof value === "function")) start = loaded;
  } catch {}
  const hosts = new AsyncLocalStorage<ClientCompileHost>();
  let compiler: StartCompiler | undefined;

  return {
    reset() {
      compiler = undefined;
    },
    async compile(code: string, id: string, host: ClientCompileHost) {
      if (TANSTACK_PACKAGE.test(id)) return null;
      if (!start) {
        if (!CLIENT_COMPILED_FACTORY_NAME.test(code)) return null;
        throw new Error(
          `${id} uses createServerOnlyFn, createIsomorphicFn or createMiddleware, whose ` +
            `server-side code must stay out of the remote's server container (${container}). ` +
            "@module-federation/tanstack could not load TanStack Start's compiler from " +
            "@tanstack/start-plugin-core to remove it; this TanStack Start version is not " +
            "supported.",
        );
      }
      const detectedKinds = start.detectKindsInCode(code, "client");
      if (!CLIENT_COMPILED_KINDS.some((kind) => detectedKinds.has(kind))) return null;
      const startCompiler = (compiler ??= new start.StartCompiler({
        env: "client",
        envName,
        framework: "react",
        getKnownServerFns: () => ({}),
        loadModule: async (moduleId: string) => {
          const moduleCode = await hosts.getStore()!.load(moduleId);
          startCompiler.ingestModule({ code: moduleCode, id: moduleId });
        },
        lookupConfigurations: start.getLookupConfigurationsForEnv("client", "react"),
        lookupKinds: new Set(CLIENT_COMPILED_KINDS),
        mode: host.mode,
        providerEnvName: envName,
        resolveId: (source: string, importer: string) =>
          hosts.getStore()!.resolve(source, importer),
        root,
      }));
      return hosts.run(host, () => startCompiler.compile({ code, detectedKinds, id }));
    },
  };
}
