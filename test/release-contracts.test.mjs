import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import Module, { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packageRoot = join(root, "packages", "tanstack");
const packageRequire = createRequire(join(packageRoot, "package.json"));
const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const rootPackageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const ciWorkflow = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
const previewWorkflow = readFileSync(join(root, ".github", "workflows", "pkg-pr-new.yml"), "utf8");
const releaseWorkflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
const releasePleaseWorkflow = readFileSync(
  join(root, ".github", "workflows", "release-please.yml"),
  "utf8",
);
const releasePleaseConfig = JSON.parse(
  readFileSync(join(root, "release-please-config.json"), "utf8"),
);
const releasePleaseManifest = JSON.parse(
  readFileSync(join(root, ".release-please-manifest.json"), "utf8"),
);
const { tanstackStartModuleFederation } = await import(
  pathToFileURL(join(packageRoot, "dist", "index.js")).href
);
const { eagerShared, resolveShared } = await import(
  pathToFileURL(join(packageRoot, "dist", "shared.js")).href
);
const { tanstackStartModuleFederation: tanstackStartRsbuildModuleFederation } = await import(
  pathToFileURL(join(packageRoot, "dist", "rsbuild.js")).href
);
const { createContainerClientCompile, createServerOnlyModuleCheck } = await import(
  pathToFileURL(join(packageRoot, "dist", "server-container.js")).href
);

function upstreamOptions(options) {
  const plugins = tanstackStartModuleFederation(options);
  assert.ok(Array.isArray(plugins), "federation wrapper returns Vite plugins");
  const upstream = plugins.filter((plugin) => plugin.name === "module-federation-vite");
  assert.equal(upstream.length, 1, "wrapper delegates to one federation instance");
  assert.ok(upstream[0]._options, "upstream plugin exposes normalized options");
  return upstream[0]._options;
}

test("applies TanStack-safe defaults", () => {
  const options = upstreamOptions({
    name: "host",
    filename: undefined,
    manifest: undefined,
    hostInitInjectLocation: undefined,
  });
  assert.equal(options.filename, "remoteEntry.js");
  assert.equal(options.manifest, true);
  assert.equal(options.hostInitInjectLocation, "entry");
  assert.equal(options.shared.react.shareConfig.singleton, true);
  assert.equal(options.shared.react.shareConfig.eager, false, "remote-only builds stay lazy");
  assert.equal(options.shared["react-dom"].shareConfig.singleton, true);
  for (const dependency of ["@tanstack/react-router", "@tanstack/router-core"]) {
    assert.equal(options.shared[dependency].shareConfig.singleton, true);
    assert.equal(options.shared[dependency].shareConfig.eager, false);
  }
});

test("Vite hosts provide their own React eagerly so remotes cannot replace it", () => {
  const options = upstreamOptions({
    name: "host",
    remotes: { remote: { type: "module", name: "remote", entry: "remoteEntry.js" } },
  });
  for (const dependency of [
    "react",
    "react-dom",
    "@tanstack/react-router",
    "@tanstack/router-core",
  ]) {
    assert.equal(options.shared[dependency].shareConfig.singleton, true);
    assert.equal(options.shared[dependency].shareConfig.eager, true, `${dependency} is eager`);
    assert.notEqual(options.shared[dependency].shareConfig.import, false);
  }

  const overridden = upstreamOptions({
    name: "host",
    remotes: { remote: { type: "module", name: "remote", entry: "remoteEntry.js" } },
    shared: { react: { singleton: true } },
  });
  assert.equal(overridden.shared.react.shareConfig.eager, false, "explicit entries win");
});

test("Vite hosts preserve SSR entry-loader revalidation options", () => {
  const options = upstreamOptions({
    name: "host",
    ssrEntryLoader: {
      fetchMaxBytes: 1024,
      fetchTimeoutMs: 5000,
      maxAgeMs: 1000,
      strategy: "vm",
    },
  });
  assert.deepEqual(options.ssrEntryLoader, {
    fetchMaxBytes: 1024,
    fetchTimeoutMs: 5000,
    maxAgeMs: 1000,
    strategy: "vm",
  });
});

test("Vite hybrids keep host shares eager while preserving remote exposes", () => {
  const options = upstreamOptions({
    name: "hybrid",
    exposes: { "./Card": "./src/Card.tsx" },
    remotes: { remote: { type: "module", name: "remote", entry: "remoteEntry.js" } },
  });
  assert.ok(options.exposes["./Card"]);
  assert.equal(options.shared.react.shareConfig.eager, true);
  assert.equal(options.shared["@tanstack/react-router"].shareConfig.eager, true);
});

test("preserves explicit federation settings and shared entries", () => {
  const options = upstreamOptions({
    name: "remote",
    filename: "custom-entry.js",
    manifest: false,
    hostInitInjectLocation: "html",
    shared: {
      react: { singleton: false, requiredVersion: "^19.0.0" },
      lodash: { singleton: true },
    },
  });
  assert.equal(options.filename, "custom-entry.js");
  assert.equal(options.manifest, false);
  assert.equal(options.hostInitInjectLocation, "html");
  assert.equal(options.shared.react.shareConfig.singleton, false);
  assert.equal(options.shared.react.shareConfig.requiredVersion, "^19.0.0");
  assert.equal(options.shared.lodash.shareConfig.singleton, true);
  assert.ok(options.shared["react-dom"], "unconfigured React DOM remains shared");
});

test("does not mutate the caller's options", () => {
  const options = {
    name: "host",
    shared: { react: { singleton: false } },
    remotes: { remote: { type: "module", name: "remote", entry: "remoteEntry.js" } },
  };
  const before = structuredClone(options);
  upstreamOptions(options);
  assert.deepEqual(options, before);
});

test("accepts the upstream array form", () => {
  const options = upstreamOptions({ name: "remote", shared: ["lodash", "react"] });
  assert.deepEqual(Object.keys(options.shared).sort(), [
    "@tanstack/react-router",
    "@tanstack/router-core",
    "lodash",
    "react",
    "react-dom",
  ]);
  assert.equal(options.shared.react.shareConfig.singleton, true);
  assert.equal(options.shared["react-dom"].shareConfig.singleton, true);
});

test("leaves the build target to each TanStack environment", () => {
  const options = upstreamOptions({ name: "host", target: "node" });
  assert.equal(options.target, undefined);
});

function vitePlugin(name) {
  const plugin = tanstackStartModuleFederation({ name: "host" }).find(
    (candidate) => candidate.name === name,
  );
  assert.ok(plugin, `${name} is registered`);
  return plugin;
}

test("the Vite adapter fails fast on Vite 7", () => {
  const plugin = vitePlugin("tanstack-start-federation:vite-version");
  assert.throws(
    () => plugin.config.call({ meta: { viteVersion: "7.3.6" } }),
    /requires Vite 8; this project runs Vite 7\.3\.6/,
  );
  assert.doesNotThrow(() => plugin.config.call({ meta: { viteVersion: "8.3.2" } }));
});

test("Vite dev servers inline each app's server function base in its client code", () => {
  // Vite's dev client assigns `define` entries to globalThis, so a host and a Vite remote
  // in one page would share whichever base loaded last.
  const plugin = vitePlugin("tanstack-start-federation:dev-server-fn-base");
  assert.equal(plugin.apply, "serve");
  const environment = (consumer) => ({
    config: {
      consumer,
      define: { "process.env.TSS_SERVER_FN_BASE": JSON.stringify("/_serverFn/") },
    },
  });
  assert.equal(plugin.applyToEnvironment(environment("client")), true);
  assert.equal(plugin.applyToEnvironment(environment("server")), false);

  const code = "const url = process.env.TSS_SERVER_FN_BASE + functionId;";
  assert.ok(code.includes(plugin.transform.filter.code));
  const { code: inlined } = plugin.transform.handler.call(
    { environment: environment("client") },
    code,
  );
  assert.equal(inlined, 'const url = "/_serverFn/" + functionId;');
});

test("Vite adapters inject the configured stylesheet resolver", () => {
  const plugin = tanstackStartModuleFederation({
    name: "host",
    remotes: {
      remote: {
        type: "module",
        name: "remote",
        entry: "https://remote.example/mf-manifest.json",
      },
    },
  }).find(({ name }) => name === "tanstack-start-federation:remote-stylesheet-resolver");
  assert.ok(plugin);
  assert.equal(plugin.enforce, "pre");
  const resolved = plugin.resolveId("@module-federation/tanstack/remote-stylesheet-resolver");
  assert.equal(resolved, "\0@module-federation/tanstack/remote-stylesheet-resolver");
  assert.match(plugin.load(resolved), /https:\/\/remote\.example\/mf-manifest\.json/);
  // Vite has one remote configuration for both environments, so links use it as is.
  assert.doesNotMatch(plugin.load(resolved), /publicRemotes/);
  // An installed package must stay in Vite's module graph, or the runtime's import of the
  // resolver never reaches this plugin.
  assert.deepEqual(plugin.configEnvironment("ssr"), {
    optimizeDeps: { exclude: ["@module-federation/tanstack"] },
    resolve: { noExternal: ["@module-federation/tanstack"] },
  });
});

test("adapter resolver modules keep a remote's key, name, and alias", async () => {
  const plugin = tanstackStartModuleFederation({
    name: "host",
    remotes: {
      keyed: {
        alias: "catalog",
        entry: "https://remote.example/remoteEntry.js?token=abc",
        name: "remote",
        shareScope: "private",
        type: "module",
      },
    },
  }).find(({ name }) => name === "tanstack-start-federation:remote-stylesheet-resolver");
  const code = plugin.load("\0@module-federation/tanstack/remote-stylesheet-resolver");
  assert.doesNotMatch(code, /shareScope|private/);

  const remotes = JSON.parse(/createRemoteStylesheetResolver\((.*)\);/.exec(code)[1]);
  const { createRemoteStylesheetResolver } = await import(
    pathToFileURL(join(root, "packages", "tanstack", "dist", "runtime.js")).href
  );
  const resolve = createRemoteStylesheetResolver(remotes);
  for (const remote of ["keyed", "catalog", "remote"]) {
    assert.deepEqual(await resolve(`${remote}/Card`), {
      expose: "./Card",
      manifestUrl: "https://remote.example/mf-manifest.json?token=abc",
    });
  }
});

test("Rsbuild shared defaults never mutate caller overrides", () => {
  const callerShared = { react: { eager: false, singleton: false } };
  const before = structuredClone(callerShared);
  const shared = resolveShared(callerShared, eagerShared);

  assert.deepEqual(callerShared, before);
  assert.deepEqual(shared.react, { eager: false, singleton: false });
  assert.deepEqual(shared["react-dom"], { eager: true, singleton: true });
  assert.deepEqual(shared["@tanstack/react-router"], { eager: true, singleton: true });
  assert.deepEqual(shared["@tanstack/router-core"], { eager: true, singleton: true });
});

const rsbuildRemote = { name: "test_remote", exposes: { "./Card": "./src/Card.tsx" } };
const rsbuildHost = {
  name: "test_host",
  remotes: { remote: "remote@http://remote/mf-manifest.json" },
};

test("Rsbuild hosts share eager React; remotes and server containers stay lazy", () => {
  const [hostClient, hostServer] = federationOptions({ federation: rsbuildHost, server: true });
  const [remoteClient, remoteContainer] = federationOptions({
    federation: rsbuildRemote,
    server: true,
  });

  for (const [options, server] of [
    [hostClient, false],
    [hostServer, true],
  ]) {
    for (const dependency of [
      "react",
      "react-dom",
      "@tanstack/react-router",
      "@tanstack/router-core",
    ]) {
      assert.deepEqual(options.shared[dependency], {
        ...(server ? { import: false } : {}),
        eager: true,
        singleton: true,
      });
    }
  }
  for (const options of [remoteClient, remoteContainer]) {
    for (const dependency of [
      "react",
      "react-dom",
      "@tanstack/react-router",
      "@tanstack/router-core",
    ]) {
      assert.deepEqual(options.shared[dependency], { singleton: true });
    }
  }
});

test("Rsbuild SSR preserves explicit shared import and scope settings", () => {
  const [, server] = federationOptions({
    federation: {
      ...rsbuildHost,
      shared: {
        react: "preact/compat",
        "@tanstack/react-router": {
          singleton: true,
          shareKey: "router",
          shareScope: "custom",
        },
        lodash: { import: "lodash-es", singleton: true },
      },
    },
    server: true,
  });

  assert.equal(server.shared.react.import, "preact/compat");
  assert.equal(server.shared["@tanstack/react-router"].import, false);
  assert.equal(server.shared["@tanstack/react-router"].shareKey, "router");
  assert.equal(server.shared["@tanstack/react-router"].shareScope, "custom");
  assert.deepEqual(server.shared.lodash, { import: "lodash-es", singleton: true });
});

test("Rsbuild enables async startup unless the caller disables it", () => {
  const [enabled] = federationOptions({ federation: rsbuildRemote });
  assert.equal(enabled.experiments.asyncStartup, true);

  const [disabled] = federationOptions({
    federation: { ...rsbuildRemote, experiments: { asyncStartup: false } },
  });
  assert.equal(disabled.experiments.asyncStartup, false);
});

test("Rsbuild federation is browser-only by default", () => {
  const pluginNames = (federation) =>
    tanstackStartRsbuildModuleFederation({ federation }).map(({ name }) => name);
  assert.deepEqual(pluginNames(rsbuildRemote), [
    "rsbuild:module-federation-enhanced",
    "tanstack-start-federation-remote-stylesheet-resolver",
    "tanstack-start-federation-client-compat",
  ]);
  assert.deepEqual(pluginNames(rsbuildHost), [
    "rsbuild:module-federation-enhanced",
    "tanstack-start-federation-remote-stylesheet-resolver",
    "tanstack-start-federation-remote-retry",
    "tanstack-start-federation-client-compat",
  ]);
});

test("Rsbuild adapters inject the configured stylesheet resolver", () => {
  const plugin = tanstackStartRsbuildModuleFederation({
    federation: {
      name: "host",
      remotes: { base: "base@http://base/mf-manifest.json" },
    },
    client: { remotes: { client: "client@http://client/mf-manifest.json" } },
    server: { remotes: { server: "server@http://server/mf-manifest.json" } },
  }).find(({ name }) => name === "tanstack-start-federation-remote-stylesheet-resolver");
  assert.ok(plugin);

  let modifyBundlerChain;
  plugin.setup({
    modifyBundlerChain: (handler) => {
      modifyBundlerChain = handler;
    },
  });
  assert.equal(typeof modifyBundlerChain, "function");

  const chain = {
    plugin(name) {
      assert.equal(name, "tanstack-start-remote-stylesheet-resolver");
      return {
        use(value) {
          chain.replacement = value;
        },
      };
    },
  };
  class NormalModuleReplacementPlugin {
    constructor(resourceRegExp, newResource) {
      this.resourceRegExp = resourceRegExp;
      this.newResource = newResource;
    }
  }

  const injectedModule = (isServer) => {
    chain.replacement = undefined;
    modifyBundlerChain(chain, { isServer, rspack: { NormalModuleReplacementPlugin } });
    const replacement = chain.replacement;
    assert.ok(replacement);
    assert.ok(
      replacement.resourceRegExp.test("@module-federation/tanstack/remote-stylesheet-resolver"),
    );
    const resource = {
      request: "@module-federation/tanstack/remote-stylesheet-resolver",
    };
    replacement.newResource(resource);
    assert.match(resource.request, /^data:text\/javascript,/);
    return decodeURIComponent(resource.request.slice("data:text/javascript,".length));
  };

  assert.match(injectedModule(false), /http:\/\/client\/mf-manifest\.json/);
  assert.doesNotMatch(injectedModule(false), /http:\/\/server\/mf-manifest\.json/);
  assert.match(injectedModule(true), /http:\/\/server\/mf-manifest\.json/);
  // The server bundle knows the client remotes only to link stylesheets the browser loads.
  assert.match(injectedModule(true), /publicRemotes/);
});

/** The stylesheet resolver module an Rsbuild adapter injects into the client or server bundle. */
function rsbuildStylesheetResolverModule(options, isServer) {
  const plugin = tanstackStartRsbuildModuleFederation(options).find(
    ({ name }) => name === "tanstack-start-federation-remote-stylesheet-resolver",
  );
  let modifyBundlerChain;
  plugin.setup({ modifyBundlerChain: (handler) => (modifyBundlerChain = handler) });
  let replacement;
  const chain = { plugin: () => ({ use: (value) => (replacement = value) }) };
  class NormalModuleReplacementPlugin {
    constructor(_resourceRegExp, newResource) {
      this.newResource = newResource;
    }
  }
  modifyBundlerChain(chain, { isServer, rspack: { NormalModuleReplacementPlugin } });
  const resource = { request: "@module-federation/tanstack/remote-stylesheet-resolver" };
  replacement.newResource(resource);
  return decodeURIComponent(resource.request.slice("data:text/javascript,".length));
}

/** Evaluates a generated resolver module against the built runtime. */
function importStylesheetResolverModule(code) {
  const runtime = pathToFileURL(join(packageRoot, "dist", "runtime.js")).href;
  const source = code.replace('"@module-federation/tanstack/runtime"', JSON.stringify(runtime));
  return import(`data:text/javascript,${encodeURIComponent(source)}`);
}

test("Rsbuild server stylesheet links use the browser's remote URLs", async () => {
  const internalManifest = "http://catalog-svc.internal:48204/mf-manifest.json";
  const publicManifest = "https://catalog.example.test/mf-manifest.json";
  const options = {
    federation: { name: "host", remotes: { catalog: `catalog@${publicManifest}` } },
    server: {
      remotes: {
        catalog: `catalog@${internalManifest}`,
        internal_only: "internal_only@http://internal-only.internal:48205/mf-manifest.json",
      },
    },
  };

  // The server fetches the manifest internally and links stylesheets from the public URL.
  const server = await importStylesheetResolverModule(
    rsbuildStylesheetResolverModule(options, true),
  );
  assert.deepEqual(await server.resolveRemoteStylesheet("catalog/Card"), {
    expose: "./Card",
    manifestUrl: internalManifest,
    publicManifestUrl: publicManifest,
  });
  // A server remote the browser does not load keeps its own manifest URL.
  assert.deepEqual(await server.resolveRemoteStylesheet("internal_only/Card"), {
    expose: "./Card",
    manifestUrl: "http://internal-only.internal:48205/mf-manifest.json",
  });

  // Server addresses never reach the browser bundle.
  const clientCode = rsbuildStylesheetResolverModule(options, false);
  assert.doesNotMatch(clientCode, /\.internal/);
  const client = await importStylesheetResolverModule(clientCode);
  assert.deepEqual(await client.resolveRemoteStylesheet("catalog/Card"), {
    expose: "./Card",
    manifestUrl: publicManifest,
  });

  // Without server remotes of its own, the server bundle resolves exactly like the browser.
  const shared = { federation: options.federation, server: true };
  assert.equal(
    rsbuildStylesheetResolverModule(shared, true),
    rsbuildStylesheetResolverModule(shared, false),
  );
  assert.doesNotMatch(rsbuildStylesheetResolverModule(shared, true), /publicRemotes/);
});

test("Rsbuild host detection honors client and server remote overrides", () => {
  const plugins = tanstackStartRsbuildModuleFederation({
    federation: { name: "host", exposes: {} },
    client: { remotes: { client: "client@http://client/mf-manifest.json" } },
    server: { remotes: { server: "server@http://server/mf-manifest.json" } },
  });

  assert.ok(plugins.some(({ name }) => name === "tanstack-start-federation-remote-retry"));
  assert.equal(
    plugins.filter(({ name }) => name === "rsbuild:module-federation-enhanced").length,
    2,
  );
});

test("Rsbuild stylesheet resolver normalizes external and array remotes", () => {
  const plugin = tanstackStartRsbuildModuleFederation({
    federation: {
      name: "host",
      remotes: [
        { external: { external: ["array_remote@http://array/mf-manifest.json"] } },
        { external_remote: { external: "http://external/mf-manifest.json" } },
      ],
    },
  }).find(({ name }) => name === "tanstack-start-federation-remote-stylesheet-resolver");
  let modifyBundlerChain;
  plugin.setup({ modifyBundlerChain: (handler) => (modifyBundlerChain = handler) });

  let replacement;
  const chain = { plugin: () => ({ use: (value) => (replacement = value) }) };
  class NormalModuleReplacementPlugin {
    constructor(_resourceRegExp, newResource) {
      this.newResource = newResource;
    }
  }
  modifyBundlerChain(chain, { isServer: false, rspack: { NormalModuleReplacementPlugin } });
  const resource = {
    request: "@module-federation/tanstack/remote-stylesheet-resolver",
  };
  replacement.newResource(resource);
  const code = decodeURIComponent(resource.request.slice("data:text/javascript,".length));
  assert.match(code, /http:\/\/array\/mf-manifest\.json/);
  assert.match(code, /http:\/\/external\/mf-manifest\.json/);
});

test("Rsbuild remotes resolve browser chunks from their own origin", () => {
  const remoteClient = { name: "client", output: { publicPath: "/" } };
  runHooks(clientCompat(rsbuildRemote)).onBeforeCreateCompiler({ bundlerConfigs: [remoteClient] });
  assert.equal(remoteClient.output.publicPath, "auto");

  const cdnClient = { name: "client", output: { publicPath: "https://cdn.example/remote/" } };
  runHooks(clientCompat(rsbuildRemote)).onBeforeCreateCompiler({ bundlerConfigs: [cdnClient] });
  assert.equal(cdnClient.output.publicPath, "https://cdn.example/remote/");

  const hostClient = { name: "client", output: { publicPath: "/" } };
  runHooks(clientCompat(rsbuildHost)).onBeforeCreateCompiler({ bundlerConfigs: [hostClient] });
  assert.deepEqual(hostClient.output, {
    chunkFormat: "array-push",
    chunkLoading: "jsonp",
    chunkLoadingGlobal: "chunk_test_host",
    module: false,
    publicPath: "/",
    uniqueName: "test_host",
  });
});

test("Rsbuild hosts can load a remote again after it failed", () => {
  const plugin = tanstackStartRsbuildModuleFederation({ federation: rsbuildHost }).find(
    ({ name }) => name === "tanstack-start-federation-remote-retry",
  );
  let transform;
  plugin.setup({ transform: (options, handler) => (transform = { handler, options }) });
  const runtimeRoot = findPackageRoot(
    createRequire(packageRequire.resolve("@module-federation/rsbuild-plugin")).resolve(
      "@module-federation/webpack-bundler-runtime",
    ),
  );
  for (const file of ["remotes.cjs", "remotes.js"]) {
    const path = join(runtimeRoot, "dist", file);
    assert.ok(transform.options.test.test(path), file);
    const code = readFileSync(path, "utf8");
    const patched = transform.handler({ code });
    assert.equal(patched.split("\n").length, code.split("\n").length, `${file} keeps its lines`);
    // Without strict handling, a module that threw stays cached with empty exports; Rspack's
    // strict handling caches the error instead. The failed module must leave the cache.
    assert.match(
      patched,
      /webpackRequire\.m\[id\] = \(\) => \{ if \(webpackRequire\.c\) delete webpackRequire\.c\[id\];\s*throw error;/,
      file,
    );
  }
});

test("Rsbuild SSR hosts with maxAgeMs refresh the remotes their imports loaded", async (t) => {
  const refreshPlugins = (server) =>
    tanstackStartRsbuildModuleFederation({ federation: rsbuildHost, server }).filter(
      ({ name }) => name === "tanstack-start-federation-remote-refresh",
    );
  assert.equal(refreshPlugins(false).length, 0);
  assert.equal(refreshPlugins(true).length, 0);
  const maxAgeMs = 50;
  const [plugin] = refreshPlugins({ ssrEntryLoader: { maxAgeMs } });
  let transform;
  plugin.setup({ transform: (options, handler) => (transform = { handler, options }) });
  // A browser keeps the version its page rendered with.
  assert.deepEqual(transform.options.environments, ["ssr"]);

  const runtimeRoot = findPackageRoot(
    createRequire(packageRequire.resolve("@module-federation/rsbuild-plugin")).resolve(
      "@module-federation/webpack-bundler-runtime",
    ),
  );
  const patch = (file) => {
    const path = join(runtimeRoot, "dist", file);
    assert.ok(transform.options.test.test(path), file);
    const code = readFileSync(path, "utf8");
    const patched = transform.handler({ code });
    assert.notEqual(patched, code, file);
    assert.equal(patched.split("\n").length, code.split("\n").length, `${file} keeps its lines`);
    return { path, patched };
  };
  patch("remotes.js");
  assert.equal(transform.handler({ code: "if (data.p) return;" }), "if (data.p) return;");

  // Run the patched runtime the way a server bundle does: load the chunk, then require.
  const { path, patched } = patch("remotes.cjs");
  const runtime = new Module(path);
  runtime.filename = path;
  runtime.paths = Module._nodeModulePaths(dirname(path));
  runtime._compile(patched, path);

  let version = "v1";
  let loads = 0;
  let sharingInits = 0;
  const instance = {
    options: { shareStrategy: "version-first" },
    sharedHandler: { initializeSharing: () => sharingInits++ },
    async loadRemote(id) {
      loads++;
      const loaded = version;
      if (loaded === "offline") throw new Error("remote offline");
      return () => `${id} ${loaded}`;
    },
  };
  const webpackRequire = (id) => {
    const module = (webpackRequire.c[id] ??= { exports: {} });
    if (!module.loaded) {
      module.loaded = true;
      webpackRequire.m[id](module);
    }
    return module.exports;
  };
  Object.assign(webpackRequire, {
    c: {},
    federation: { instance },
    m: {},
    o: (object, key) => Object.hasOwn(object, key),
  });
  const options = {
    chunkId: "chunk",
    chunkMapping: { chunk: ["card"] },
    idToExternalAndNameMapping: { card: ["default", "./Card", "external"] },
    idToRemoteMap: { card: [{ externalType: "script", name: "remote" }] },
    webpackRequire,
  };
  const importCard = async () => {
    const promises = [];
    runtime.exports.remotes({ ...options, promises });
    await Promise.all(promises);
    return webpackRequire("card");
  };

  assert.equal(await importCard(), "remote/Card v1");
  version = "v2";
  assert.deepEqual(await Promise.all([importCard(), importCard()]), [
    "remote/Card v2",
    "remote/Card v2",
  ]);
  assert.equal(loads, 2, "concurrent imports share one load");

  // An outage keeps the loaded version, and is not retried before maxAgeMs.
  const { mock } = t.mock.method(console, "error", () => {});
  version = "offline";
  assert.equal(await importCard(), "remote/Card v2");
  assert.match(mock.calls[0].arguments[1].message, /^remote offline/);
  version = "v3";
  assert.equal(await importCard(), "remote/Card v2");
  assert.equal(loads, 3);
  await new Promise((resolve) => setTimeout(resolve, maxAgeMs + 10));
  assert.equal(await importCard(), "remote/Card v3");
  assert.equal(sharingInits, 1, "a refresh does not initialize every remote's shares again");
});

test("Rsbuild SSR remotes ship a Node container with the browser assets", async () => {
  const plugins = tanstackStartRsbuildModuleFederation({ federation: rsbuildRemote, server: true });
  assert.deepEqual(
    plugins.map(({ name }) => name),
    [
      "rsbuild:module-federation-enhanced",
      "tanstack-start-federation-remote-stylesheet-resolver",
      "tanstack-start-federation-client-compat",
      "tanstack-start-federation-server-container",
      "tanstack-start-federation-server-container-functions",
      "rsbuild:module-federation-enhanced",
    ],
  );

  const hooks = runHooks(
    plugins.find(({ name }) => name === "tanstack-start-federation-server-container"),
  );
  const rsbuildConfig = { environments: { client: {}, ssr: {} } };
  assert.equal(hooks.modifyRsbuildConfig.order, "pre");
  hooks.modifyRsbuildConfig.handler(rsbuildConfig);
  assert.deepEqual(rsbuildConfig.environments["mf-server"], {
    source: { entry: { "mf-server": "data:text/javascript," } },
    output: { cleanDistPath: false, emitAssets: false, target: "node" },
  });

  // The container sits next to the manifest; its chunks load over HTTP from the same
  // public path as the browser assets.
  for (const publicPath of ["http://127.0.0.1:3004/", "auto"]) {
    const client = { name: "client", output: { path: "/app/dist/client", publicPath } };
    const container = { name: "mf-server", output: {} };
    hooks.onBeforeCreateCompiler({ bundlerConfigs: [client, container] });
    assert.deepEqual(container.output, {
      chunkFilename: "ssr/[id].[contenthash:8].js",
      filename: "ssr/[name].js",
      path: "/app/dist/client",
      publicPath,
    });
  }
  assert.throws(
    () => hooks.onBeforeCreateCompiler({ bundlerConfigs: [{ name: "mf-server", output: {} }] }),
    /Register tanstackStart\(\) before tanstackStartModuleFederation\(\)/,
  );

  // The container is emitted as Module Federation builds it.
  assert.equal(hooks.processAssets, undefined);

  const [client, container] = federationOptions({ federation: rsbuildRemote, server: true });
  assert.equal(container.filename, "remoteEntry.ssr.cjs");
  assert.equal(container.manifest, false);
  assert.equal(container.remotes, undefined);
  const stats = await client.manifest.additionalData({ stats: { metaData: {} } });
  assert.deepEqual(stats.metaData.ssrRemoteEntry, {
    name: "remoteEntry.ssr.cjs",
    path: "",
    type: "commonjs-module",
  });
});

test("server containers reject the modules TanStack Start keeps out of the browser", () => {
  const check = createServerOnlyModuleCheck({ container: "remoteEntry.ssr.cjs" });
  const code = "export const value = 1;\n";
  for (const id of ["/app/src/db.server.ts", "/app/src/db.server.tsx?tsr-split=component"]) {
    assert.throws(
      () => check(code, id),
      /db\.server\.tsx? is a \*\.server\.\* file.*remoteEntry\.ssr\.cjs/,
    );
  }
  for (const [importCode, specifier] of [
    ['import "@tanstack/react-start/server-only";', "@tanstack/react-start/server-only"],
    ["import { getRequest } from '@tanstack/solid-start/server';", "@tanstack/solid-start/server"],
    ['const s = await import("@tanstack/vue-start/server");', "@tanstack/vue-start/server"],
    ['export * from "@tanstack/react-start/server";', "@tanstack/react-start/server"],
  ]) {
    assert.throws(() => check(importCode, "/app/src/card.tsx"), {
      message: new RegExp(`imports ${specifier},`),
    });
  }
  // Packages, other entry points, and modules whose server-only imports Start's compiler
  // removed from server function handlers pass.
  check('import "@tanstack/react-start/server-only";', "/app/node_modules/lib/db.server.js");
  check('import { createSsrRpc } from "@tanstack/react-start/ssr-rpc";', "/app/src/server.ts");
  check('import "@tanstack/react-start/server-entry";', "/app/src/db.server/index.ts");
  // Rsbuild checks TypeScript before its type imports are erased.
  check('import type { Ctx } from "@tanstack/react-start/server";', "/app/src/card.tsx");
  check('export type { Ctx } from "@tanstack/react-start/server";', "/app/src/card.tsx");
  check('// Not "@tanstack/react-start/server-only" here.', "/app/src/card.tsx");

  const warnings = [];
  const devCheck = createServerOnlyModuleCheck({
    container: "remoteEntry.ssr.cjs",
    warn: (message) => warnings.push(message),
  });
  devCheck(code, "/app/src/db.server.ts");
  assert.equal(warnings.length, 1);
});

test("server containers compile their modules as TanStack Start compiles the browser", async () => {
  const files = {
    "/app/src/env.ts": 'export { createServerOnlyFn as serverOnly } from "@tanstack/react-start";',
    "/app/src/probe.ts": [
      'import { createIsomorphicFn, createMiddleware } from "@tanstack/react-start";',
      'import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";',
      'import { serverOnly } from "./env";',
      'import { secret } from "./secret.server";',
      "export const readSecret = createServerOnlyFn(() => `SECRET-ONLY ${secret}`);",
      // Like Start, the compiler follows aliases in modules that name a factory.
      'export const readAliased = serverOnly(() => "SECRET-ALIASED");',
      "const iso = createIsomorphicFn();",
      'export const readTheme = iso.client(() => "client").server(() => "SECRET-ISO");',
      "export const n = (42).toString();",
      'const mw = createMiddleware().server(({ next }) => next({ context: "SECRET-MW" }));',
      'export const fn = createServerFn().middleware([mw]).handler(async () => "HANDLER");',
    ].join("\n"),
  };
  const host = {
    mode: "build",
    resolve: async (source) => (source === "./env" ? "/app/src/env.ts" : null),
    load: async (id) => files[id],
  };
  const options = { container: "remoteEntry.ssr.js", envName: "mf_server" };
  const { compile } = await createContainerClientCompile({
    ...options,
    root: join(root, "apps", "vite-remote"),
  });
  const { code } = await compile(files["/app/src/probe.ts"], "/app/src/probe.ts", host);
  assert.doesNotMatch(code, /SECRET|secret\.server/);
  assert.match(code, /createServerOnlyFn\(\) functions can only be called on the server!/);
  assert.match(code, /readTheme = \(\) => "client"/);
  // Server functions are left to Start's server compile.
  assert.match(code, /\.handler\(async \(\) => "HANDLER"\)/);
  // Other packages are compiled like the app; TanStack's own run on the server.
  const library = await compile(files["/app/src/probe.ts"], "/app/node_modules/auth/x.js", host);
  assert.doesNotMatch(library.code, /SECRET/);
  const tanstack = "/app/node_modules/@tanstack/start-client-core/dist/esm/getStartOptions.js";
  assert.equal(await compile(files["/app/src/probe.ts"], tanstack, host), null);

  // Without Start's compiler, app modules that use the factories stop the build.
  const missing = await createContainerClientCompile({ ...options, root: "/missing" });
  await assert.rejects(
    missing.compile(files["/app/src/probe.ts"], "/app/src/probe.ts", host),
    /probe\.ts uses createServerOnlyFn.*could not load TanStack Start's compiler/,
  );
  const mention = "// Unlike createMiddlewares, this is plain.";
  assert.equal(await missing.compile(mention, "/app/src/plain.ts", host), null);
});

// The Vite build waits for Module Federation's 10s module-parse timeout.
for (const [bundler, app, config] of [
  ["Vite", "vite-remote", "vite.config.ts"],
  ["Rsbuild", "rsbuild-ssr-remote", "rsbuild.config.ts"],
]) {
  test(`${bundler} remotes fail to build when they expose a *.server.* module`, () => {
    const source = join(root, "apps", app);
    const copy = mkdtempSync(join(tmpdir(), "mf-tanstack-server-only-"));
    try {
      cpSync(source, copy, {
        filter: (path) => !/[\\/](dist|node_modules)$/.test(path),
        recursive: true,
      });
      symlinkSync(join(source, "node_modules"), join(copy, "node_modules"), "dir");
      const configPath = join(copy, config);
      writeFileSync(
        configPath,
        readFileSync(configPath, "utf8").replace(
          "./src/server-functions.ts",
          "./src/greeting.server.ts",
        ),
      );
      const bin = join(source, "node_modules", ".bin", bundler.toLowerCase());
      const result = spawnSync(bin, ["build"], { cwd: copy, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stdout + result.stderr, /greeting\.server\.ts is a \*\.server\.\* file/);
    } finally {
      rmSync(copy, { force: true, recursive: true });
    }
  });
}

test("Rsbuild SSR hosts load remotes from an async-node CommonJS server", () => {
  const plugins = tanstackStartRsbuildModuleFederation({ federation: rsbuildHost, server: true });
  assert.deepEqual(
    plugins.map(({ name }) => name),
    [
      "rsbuild:module-federation-enhanced",
      "tanstack-start-federation-remote-stylesheet-resolver",
      "tanstack-start-federation-remote-retry",
      "tanstack-start-federation-client-compat",
      "rsbuild:module-federation-enhanced",
      "tanstack-start-federation-ssr-compat",
    ],
  );

  const [, server] = federationOptions({ federation: rsbuildHost, server: true });
  assert.equal(server.manifest, false);
  assert.equal(server.exposes, undefined);
  assert.ok(server.runtimePlugins.includes("@module-federation/tanstack/node-entry-loader"));

  const hooks = runHooks(
    plugins.find(({ name }) => name === "tanstack-start-federation-ssr-compat"),
  );
  const serverConfig = { name: "ssr", output: { chunkLoadingGlobal: "stale" } };
  hooks.onBeforeCreateCompiler({ bundlerConfigs: [{ name: "client", output: {} }, serverConfig] });
  assert.equal(serverConfig.target, "async-node");
  assert.deepEqual(serverConfig.output, {
    chunkFilename: "[id].test_host.cjs",
    chunkFormat: "commonjs",
    chunkLoading: "async-node",
    filename: "[name].cjs",
    library: { type: "commonjs2" },
    module: false,
  });

  const environmentConfig = () => ({ dev: {}, output: { distPath: { root: "dist/server" } } });
  const buildConfig = environmentConfig();
  hooks.modifyEnvironmentConfig(buildConfig, { name: "ssr" });
  assert.equal(buildConfig.dev.writeToDisk, true, "async-node chunks are read from disk");
  assert.equal(buildConfig.output.distPath.root, "dist/server");

  // A dev server writes its bundle elsewhere, so a production build in dist/server survives.
  const devHooks = runHooks(
    plugins.find(({ name }) => name === "tanstack-start-federation-ssr-compat"),
    { action: "dev" },
  );
  const devConfig = environmentConfig();
  devHooks.modifyEnvironmentConfig(devConfig, { name: "ssr" });
  assert.equal(devConfig.dev.writeToDisk, true);
  assert.equal(
    devConfig.output.distPath.root,
    join("/app", "node_modules", ".cache", "tanstack-start-federation", "ssr"),
  );

  const emitted = {};
  hooks.processAssets.handler({
    assets: { "index.cjs": {} },
    compilation: { emitAsset: (name, source) => (emitted[name] = source.source()) },
    sources: {
      RawSource: class {
        constructor(value) {
          this.value = value;
        }
        source() {
          return this.value;
        }
      },
    },
  });
  assert.deepEqual(hooks.processAssets.options, { stage: "additional", environments: ["ssr"] });
  assert.match(emitted["index.js"], /await createRequire\(import\.meta\.url\)\("\.\/index\.cjs"\)/);
});

test("Rsbuild SSR hosts forward server entry revalidation options", () => {
  const [, server] = federationOptions({
    federation: rsbuildHost,
    server: {
      ssrEntryLoader: {
        fetchMaxBytes: 1024,
        fetchTimeoutMs: 5000,
        maxAgeMs: 1000,
        strategy: "vm",
      },
    },
  });
  assert.deepEqual(server.runtimePlugins.at(-1), [
    "@module-federation/tanstack/node-entry-loader",
    { fetchMaxBytes: 1024, fetchTimeoutMs: 5000, maxAgeMs: 1000, strategy: "vm" },
  ]);
});

test("Rsbuild ESM server output is left to TanStack Start", () => {
  const plugins = tanstackStartRsbuildModuleFederation({
    federation: rsbuildHost,
    server: { forceCommonJsOutput: false },
  });
  const hooks = runHooks(
    plugins.find(({ name }) => name === "tanstack-start-federation-ssr-compat"),
  );
  const serverConfig = { name: "ssr", output: { chunkFilename: "[id].js", filename: "[name].js" } };
  hooks.onBeforeCreateCompiler({ bundlerConfigs: [serverConfig] });
  assert.deepEqual(serverConfig, {
    name: "ssr",
    output: { chunkFilename: "[id].js", filename: "[name].js" },
  });
  assert.equal(hooks.processAssets, undefined);
  assert.equal(hooks.modifyEnvironmentConfig, undefined);
});

function clientCompat(federation) {
  return tanstackStartRsbuildModuleFederation({ federation }).find(
    ({ name }) => name === "tanstack-start-federation-client-compat",
  );
}

/** Returns the Module Federation options each enhanced plugin receives, in plugin order. */
function federationOptions(options) {
  return tanstackStartRsbuildModuleFederation(options)
    .filter(({ name }) => name === "rsbuild:module-federation-enhanced")
    .map((plugin) => {
      let exposed;
      plugin.setup(
        new Proxy(
          {},
          {
            get(_, key) {
              if (key === "context") return { callerName: "rsbuild" };
              if (key === "expose") return (_name, api) => (exposed = api);
              if (key === "getRsbuildConfig") return () => ({});
              return () => {};
            },
          },
        ),
      );
      return exposed.getOptions();
    });
}

/** Runs a plugin's setup against a recording API and returns the hooks it registered. */
function runHooks(plugin, { action = "build" } = {}) {
  const hooks = {};
  plugin.setup({
    context: { action, rootPath: "/app" },
    modifyEnvironmentConfig: (handler) => (hooks.modifyEnvironmentConfig = handler),
    modifyRsbuildConfig: (hook) => (hooks.modifyRsbuildConfig = hook),
    onBeforeCreateCompiler: (handler) => (hooks.onBeforeCreateCompiler = handler),
    processAssets: (options, handler) => (hooks.processAssets = { handler, options }),
  });
  return hooks;
}

test("published metadata selects ESM and CommonJS builds with matching types", () => {
  assert.equal(packageJson.type, "module");
  assert.equal(packageJson.exports["."].import.default, "./dist/index.js");
  assert.equal(packageJson.exports["."].import.types, "./dist/index.d.ts");
  assert.equal(packageJson.exports["."].require.default, "./dist/index.cjs");
  assert.equal(packageJson.exports["."].require.types, "./dist/index.d.cts");
  assert.equal(
    packageRequire.resolve("@module-federation/tanstack"),
    join(packageRoot, "dist", "index.cjs"),
  );
  for (const file of ["index.cjs", "index.js", "index.d.cts", "index.d.ts"]) {
    assert.ok(existsSync(join(packageRoot, "dist", file)), `dist/${file} exists`);
  }
});

test("clean consumers resolve CJS and ESM entrypoints without the other adapter", () => {
  const viteConsumer = createConsumer(["@module-federation/vite"]);
  const rsbuildConsumer = createConsumer(["@module-federation/rsbuild-plugin", "@rsbuild/core"]);

  try {
    const viteRequire = createRequire(join(viteConsumer, "consumer.cjs"));
    const rsbuildRequire = createRequire(join(rsbuildConsumer, "consumer.cjs"));
    const cjsRoot = viteRequire("@module-federation/tanstack");
    const cjsRsbuild = rsbuildRequire("@module-federation/tanstack/rsbuild");

    assert.equal(typeof cjsRoot.tanstackStartModuleFederation, "function");
    assert.equal(typeof cjsRsbuild.tanstackStartModuleFederation, "function");
    assertConsumerImport(viteConsumer, "@module-federation/tanstack");
    assertConsumerImport(viteConsumer, "@module-federation/tanstack/vite");
    assertConsumerImport(rsbuildConsumer, "@module-federation/tanstack/rsbuild");
  } finally {
    rmSync(viteConsumer, { force: true, recursive: true });
    rmSync(rsbuildConsumer, { force: true, recursive: true });
  }

  assert.doesNotMatch(
    readFileSync(join(packageRoot, "dist", "rsbuild.js"), "utf8"),
    /@module-federation\/vite/,
  );
  assert.doesNotMatch(
    readFileSync(join(packageRoot, "dist", "vite.js"), "utf8"),
    /@module-federation\/rsbuild-plugin/,
  );
});

test("runtime subpaths load without a bundler adapter", async () => {
  // Route code imports the runtime helpers, so React is always installed next to them.
  const consumer = createConsumer(["react"]);
  try {
    const consumerRequire = createRequire(join(consumer, "consumer.cjs"));
    const runtime = consumerRequire("@module-federation/tanstack/runtime");
    const loader = consumerRequire("@module-federation/tanstack/node-entry-loader");
    const serverFunctions = consumerRequire("@module-federation/tanstack/server-functions");
    const stylesheetResolver = consumerRequire(
      "@module-federation/tanstack/remote-stylesheet-resolver",
    );
    assert.equal(typeof runtime.getRemoteStylesheets, "function");
    assert.equal(typeof runtime.lazyRemote, "function");
    assert.equal(typeof runtime.RemoteFetchError, "function");
    assert.equal(typeof runtime.REMOTE_ERROR_CODES, "object");
    assert.equal(typeof runtime.REMOTE_ERROR_DESCRIPTIONS, "object");
    assert.equal(runtime.REMOTE_ERROR_CODES.remoteFetchTimeout, "TANSTACK-REMOTE-FETCH-TIMEOUT");
    assert.equal(typeof loader.default, "function");
    assert.equal(typeof loader.RemoteEntryError, "function");
    assert.equal(typeof serverFunctions.RemoteServerFunctionError, "function");
    assert.equal(typeof stylesheetResolver.resolveRemoteStylesheet, "function");
    await assert.rejects(
      stylesheetResolver.resolveRemoteStylesheet("remote/Card"),
      /No Module Federation adapter resolver is available/,
    );
    await assert.rejects(
      runtime.getRemoteStylesheets("remote/Card"),
      /No Module Federation adapter resolver is available/,
    );
    assertConsumerImport(
      consumer,
      "@module-federation/tanstack/remote-stylesheet-resolver",
      "resolveRemoteStylesheet",
    );
  } finally {
    rmSync(consumer, { force: true, recursive: true });
  }

  // Route code imports the runtime helpers in the browser too.
  for (const file of ["runtime.js", "runtime.cjs"]) {
    assert.doesNotMatch(
      readFileSync(join(packageRoot, "dist", file), "utf8"),
      /node:|@module-federation\/(?:vite|rsbuild-plugin)|@rsbuild\/core/,
      file,
    );
  }
});

function assertConsumerImport(consumer, specifier, exportName = "tanstackStartModuleFederation") {
  const entry = join(consumer, "consumer.mjs");
  writeFileSync(
    entry,
    `import { ${exportName} } from ${JSON.stringify(specifier)};\n` +
      `if (typeof ${exportName} !== "function") process.exit(2);\n`,
  );
  const result = spawnSync(process.execPath, [entry], {
    cwd: consumer,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

function createConsumer(adapterPackages) {
  const consumer = mkdtempSync(join(tmpdir(), "mf-tanstack-consumer-"));
  const packageTarget = join(consumer, "node_modules", "@module-federation", "tanstack");
  mkdirSync(dirname(packageTarget), { recursive: true });
  cpSync(packageRoot, packageTarget, {
    filter: (source) => !source.includes("/node_modules/") && !source.includes("/.turbo/"),
    recursive: true,
  });

  for (const packageName of adapterPackages) {
    const adapterRoot = findPackageRoot(packageRequire.resolve(packageName));
    const adapterTarget = join(consumer, "node_modules", ...packageName.split("/"));
    mkdirSync(dirname(adapterTarget), { recursive: true });
    symlinkSync(adapterRoot, adapterTarget);
  }

  return consumer;
}

function findPackageRoot(entryPoint) {
  let directory = dirname(entryPoint);
  while (!existsSync(join(directory, "package.json"))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Could not find package root for ${entryPoint}`);
    directory = parent;
  }
  return directory;
}

test("CI uses Node versions supported by the package build toolchain", () => {
  const supportedNode = "^22.18.0 || ^24.11.0 || >=26.0.0";
  assert.equal(rootPackageJson.engines.node, supportedNode);
  assert.equal(packageJson.engines.node, supportedNode);
  assert.match(ciWorkflow, /node: \["22\.18\.0", "24", "26"\]/);
  assert.doesNotMatch(ciWorkflow, /22\.12\.0/);
});

test("bundler adapters are isolated optional peers", () => {
  for (const dependency of [
    "@module-federation/rsbuild-plugin",
    "@module-federation/vite",
    "@rsbuild/core",
    "vite",
  ]) {
    assert.ok(packageJson.peerDependencies[dependency], `${dependency} has a peer range`);
    assert.equal(packageJson.peerDependenciesMeta[dependency]?.optional, true);
  }
  assert.equal(packageJson.optionalDependencies, undefined);
});

test("GitHub prereleases publish the version validated against their tag", () => {
  assert.match(releaseWorkflow, /Tag\/version mismatch/);
  assert.doesNotMatch(releaseWorkflow, /Set deterministic prerelease version/);
  assert.doesNotMatch(
    releaseWorkflow,
    /github\.event\.release\.prerelease[\s\S]*npm pkg set version/,
  );
});

test("npm publications share one package-wide concurrency queue", () => {
  assert.match(releaseWorkflow, /group: publish-module-federation-tanstack/);
  assert.doesNotMatch(releaseWorkflow, /group:.*github\.(?:ref|run)/);
});

test("first package preview does not require an existing npm release", () => {
  assert.match(previewWorkflow, /pkg-pr-new@0\.0\.54 publish \.\/packages\/tanstack/);
  assert.doesNotMatch(previewWorkflow, /--compact/);
});

test("release-please tags the version the publish workflow validates", () => {
  assert.deepEqual(Object.keys(releasePleaseConfig.packages), ["packages/tanstack"]);
  assert.equal(releasePleaseConfig.packages["packages/tanstack"]["package-name"], packageJson.name);
  assert.equal(releasePleaseConfig["release-type"], "node");
  // release.yml requires the tag to equal the package version, without a `v` or component.
  assert.equal(releasePleaseConfig["include-v-in-tag"], false);
  assert.equal(releasePleaseConfig["include-component-in-tag"], false);
  assert.match(releaseWorkflow, /Tags must not start with v/);
  assert.equal(releasePleaseManifest["packages/tanstack"], packageJson.version);
});

test("release-please output passes the format gate in release PRs and publishes", () => {
  // release-please writes `*` bullets and blank-line runs that oxfmt rewrites.
  const { ignorePatterns } = JSON.parse(readFileSync(join(root, ".oxfmtrc.json"), "utf8"));
  assert.ok(ignorePatterns.includes("packages/tanstack/CHANGELOG.md"));
  assert.ok(ignorePatterns.includes(".release-please-manifest.json"));
});

test("release-please releases trigger the trusted publish workflow", () => {
  // Releases created with GITHUB_TOKEN do not start other workflows, so release-please uses an app token.
  assert.match(releasePleaseWorkflow, /uses: actions\/create-github-app-token@/);
  assert.match(releasePleaseWorkflow, /token: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
  assert.match(releaseWorkflow, /release:\n\s+types: \[published\]/);
  assert.doesNotMatch(releaseWorkflow, /changeset/i);
  assert.equal(existsSync(join(root, ".changeset")), false);
});
