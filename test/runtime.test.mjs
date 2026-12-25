import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { bundledImport, bundlerRuntimeDist } from "./support/bundler-remotes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages", "tanstack", "dist");
const loaderUrl = pathToFileURL(join(dist, "node-entry-loader.js")).href;
const { default: nodeEntryLoader, RemoteEntryError } = await import(loaderUrl);
const {
  createRemoteStylesheetResolver,
  dedupeRemoteStylesheets,
  getRemoteStylesheets,
  lazyRemote,
  RemoteStylesheetResolutionError,
} = await import(pathToFileURL(join(dist, "runtime.js")).href);
const { tanstackStartModuleFederation: rsbuildFederation } = await import(
  pathToFileURL(join(dist, "rsbuild.js")).href
);
// The React copy the runtime resolves.
const packageRequire = createRequire(join(root, "packages", "tanstack", "package.json"));
const { createInstance, init } = packageRequire("@module-federation/runtime");
const { createElement, Suspense } = packageRequire("react");
const { renderToPipeableStream, renderToString } = packageRequire("react-dom/server");
const { prerenderToNodeStream } = packageRequire("react-dom/static");

const files = new Map();
const requests = [];
let server;
let origin;

before(async () => {
  server = createServer((request, response) => {
    requests.push(request.url);
    const file = files.get(request.url);
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    const body = typeof file.body === "function" ? file.body() : file.body;
    const send = async () => response.writeHead(200, { "content-type": file.type }).end(await body);
    if (file.delayMs) setTimeout(send, file.delayMs);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

function serve(path, body, type = "text/javascript", delayMs = 0) {
  files.set(path, { body, delayMs, type });
  return `${origin}${path}`;
}

function loadEntry(entry, type = "commonjs-module") {
  const remoteInfo = { entry, entryGlobalName: "remote", name: "remote", type };
  return nodeEntryLoader().loadEntry({ origin: {}, remoteInfo });
}

test("loads HTTP CommonJS containers as CommonJS modules", async () => {
  // Rsbuild containers import Node built-ins through `new Function` at runtime.
  const entry = serve(
    "/cjs/remoteEntry.ssr.cjs",
    `
      const importNode = new Function("name", "return import(name)");
      module.exports = {
        init() {},
        async get(request) {
          const path = await importNode("node:path");
          return () => ({ request, separator: path.sep, filename: __filename });
        },
      };
    `,
  );

  const container = await loadEntry(entry);
  const factory = await container.get("./Card");
  assert.deepEqual(factory(), { request: "./Card", separator: "/", filename: entry });
});

test("revalidates a CommonJS server entry after maxAgeMs expires", async () => {
  let version = "v1";
  const entry = serve(
    "/revalidate/remoteEntry.ssr.cjs",
    () => `
      module.exports.remote = {
        init() {},
        async get() {
          return () => ({ default: "${version}" });
        },
      };
    `,
  );
  const host = createInstance({
    name: "revalidate_host",
    remotes: [
      {
        name: "revalidate_remote",
        entry,
        entryGlobalName: "remote",
        type: "commonjs-module",
      },
    ],
    plugins: [nodeEntryLoader({ maxAgeMs: 0 })],
  });

  assert.deepEqual(await host.loadRemote("revalidate_remote/Value"), { default: "v1" });
  version = "v2";
  assert.deepEqual(await host.loadRemote("revalidate_remote/Value"), { default: "v2" });
  assert.equal(
    requests.filter((request) => request === "/revalidate/remoteEntry.ssr.cjs").length,
    2,
  );
});

test("a revalidated CommonJS container gets its own federation instance", async () => {
  let version = "v1";
  // Like a built container: it creates a federation instance while it is evaluated, with a
  // plugin that teaches this evaluation's bundler runtime to load chunks over HTTP.
  serve(
    "/revalidate-instance/remoteEntry.ssr.cjs",
    () => `
      let loadsChunks = false;
      globalThis.initFederation({
        name: "instance_remote",
        id: "instance_remote:local",
        remotes: [],
        plugins: [
          { name: "chunk-loading", beforeInit: (args) => ((loadsChunks = true), args) },
        ],
      });
      module.exports = {
        init() {},
        async get() {
          if (!loadsChunks) throw new Error("chunk loading is not set up");
          return () => ({ default: "${version}" });
        },
      };
    `,
  );
  const manifest = serve("/revalidate-instance/mf-manifest.json", () =>
    JSON.stringify({
      id: "instance_remote",
      name: "instance_remote",
      metaData: {
        name: "instance_remote",
        type: "app",
        buildInfo: { buildVersion: "UNKNOWN", buildName: "instance_remote" },
        globalName: "instance_remote",
        publicPath: "auto",
        remoteEntry: { name: "remoteEntry.js", path: "", type: "global" },
        ssrRemoteEntry: { name: "remoteEntry.ssr.cjs", path: "", type: "commonjs-module" },
      },
      exposes: [],
      remotes: [],
      shared: [],
    }),
  );
  const host = createInstance({
    name: "instance_host",
    remotes: [{ name: "instance_remote", entry: manifest }],
    plugins: [nodeEntryLoader({ maxAgeMs: 0 })],
  });

  globalThis.initFederation = init;
  try {
    assert.deepEqual(await host.loadRemote("instance_remote/Value"), { default: "v1" });
    version = "v2";
    assert.deepEqual(await host.loadRemote("instance_remote/Value"), { default: "v2" });
  } finally {
    delete globalThis.initFederation;
  }
});

test("measures maxAgeMs from the remote entry load, not the last expose request", async () => {
  const originalNow = Date.now;
  let now = 0;
  Date.now = () => now;
  try {
    let version = "v1";
    const entry = serve(
      "/revalidate/ttl-remoteEntry.ssr.cjs",
      () => `
        module.exports.remote = {
          init() {},
          async get() {
            return () => ({ default: "${version}" });
          },
        };
      `,
    );
    const host = createInstance({
      name: "ttl_host",
      remotes: [
        {
          name: "ttl_remote",
          entry,
          entryGlobalName: "remote",
          type: "commonjs-module",
        },
      ],
      plugins: [nodeEntryLoader({ maxAgeMs: 100 })],
    });

    assert.deepEqual(await host.loadRemote("ttl_remote/Value"), { default: "v1" });
    now = 60;
    version = "v2";
    assert.deepEqual(await host.loadRemote("ttl_remote/Value"), { default: "v1" });
    now = 101;
    version = "v3";
    assert.deepEqual(await host.loadRemote("ttl_remote/Value"), { default: "v3" });
    assert.equal(
      requests.filter((request) => request === "/revalidate/ttl-remoteEntry.ssr.cjs").length,
      2,
    );
  } finally {
    Date.now = originalNow;
  }
});

test("single-flights concurrent remote revalidation requests", async () => {
  const originalNow = Date.now;
  let now = 0;
  Date.now = () => now;
  try {
    let version = "v1";
    const entry = serve(
      "/revalidate/concurrent-remoteEntry.ssr.cjs",
      () => `
        module.exports.remote = {
          init() {},
          async get() {
            return () => ({ default: "${version}" });
          },
        };
      `,
      "text/javascript",
      10,
    );
    const host = createInstance({
      name: "concurrent_revalidate_host",
      remotes: [
        {
          name: "concurrent_revalidate_remote",
          entry,
          entryGlobalName: "remote",
          type: "commonjs-module",
        },
      ],
      plugins: [nodeEntryLoader({ maxAgeMs: 100 })],
    });

    assert.deepEqual(await host.loadRemote("concurrent_revalidate_remote/Value"), {
      default: "v1",
    });
    now = 101;
    version = "v2";
    const values = await Promise.all([
      host.loadRemote("concurrent_revalidate_remote/Value"),
      host.loadRemote("concurrent_revalidate_remote/Value"),
    ]);

    assert.deepEqual(values, [{ default: "v2" }, { default: "v2" }]);
    assert.equal(
      requests.filter((request) => request === "/revalidate/concurrent-remoteEntry.ssr.cjs").length,
      2,
    );
  } finally {
    Date.now = originalNow;
  }
});

/**
 * A CommonJS container that counts its evaluations. `init` runs at its initialization, and
 * `gate` holds back its expose factories.
 */
function serveCommonJsRemote(path) {
  const remote = { evaluations: 0, gate: undefined, init: undefined, version: "v1" };
  globalThis[`remote:${path}`] = remote;
  remote.entry = serve(
    path,
    () => `
      const remote = globalThis[${JSON.stringify(`remote:${path}`)}];
      remote.evaluations++;
      module.exports.remote = {
        init() {
          remote.init?.();
        },
        async get() {
          await remote.gate;
          return () => ({ default: "${remote.version}" });
        },
      };
    `,
  );
  return remote;
}

function commonJsHost(name, remotes, maxAgeMs) {
  return createInstance({
    name,
    remotes: Object.entries(remotes).map(([remoteName, { entry }]) => ({
      name: remoteName,
      entry,
      entryGlobalName: "remote",
      type: "commonjs-module",
    })),
    plugins: [nodeEntryLoader({ maxAgeMs })],
  });
}

test("re-evaluates this adapter's CommonJS containers after maxAgeMs only when they changed", async () => {
  const path = "/revalidate-unchanged/remoteEntry.ssr.cjs";
  const container = serveCommonJsRemote(path);
  // Other containers may name their chunks without a content hash.
  const other = serveCommonJsRemote("/revalidate-unchanged/remoteEntry.cjs");
  const host = commonJsHost(
    "unchanged_revalidate_host",
    { unchanged_container: container, unchanged_other: other },
    0,
  );
  const load = async (remote) => (await host.loadRemote(`${remote}/Value`)).default;

  for (let index = 0; index < 3; index++) {
    assert.deepEqual(
      [await load("unchanged_container"), await load("unchanged_other")],
      ["v1", "v1"],
    );
  }
  // A static import keeps the first container's modules; a second one would split their state.
  assert.deepEqual([container.evaluations, other.evaluations], [1, 3]);

  const file = files.get(path);
  files.delete(path);
  assert.equal(await load("unchanged_container"), "v1");
  files.set(path, file);
  container.version = "v2";
  assert.equal(await load("unchanged_container"), "v2");
  assert.equal(container.evaluations, 2);
  // One read per expiry: the reload evaluates what the check fetched.
  assert.equal(requests.filter((request) => request === path).length, 5);
});

test("reloads a remote whose manifest moved its server entry", async () => {
  const remote = (path) => serveCommonJsRemote(`/revalidate-moved/${path}/remoteEntry.ssr.cjs`);
  const [v1, v2] = [remote("v1"), remote("v2")];
  v2.version = "v2";
  let path = "v1";
  const manifest = serve(
    "/revalidate-moved/mf-manifest.json",
    () =>
      JSON.stringify({
        id: "moved_remote",
        name: "moved_remote",
        metaData: {
          name: "moved_remote",
          type: "app",
          globalName: "remote",
          publicPath: "auto",
          buildInfo: { buildVersion: "1.0.0", buildName: "moved_remote" },
          remoteEntry: { name: "remoteEntry.js", path, type: "global" },
          ssrRemoteEntry: { name: "remoteEntry.ssr.cjs", path, type: "commonjs-module" },
          types: { path: "", name: "", zip: "", api: "" },
        },
        shared: [],
        remotes: [],
        exposes: [],
      }),
    "application/json",
  );
  const host = createInstance({
    name: "moved_host",
    remotes: [{ name: "moved_remote", entry: manifest }],
    plugins: [nodeEntryLoader({ maxAgeMs: 0 })],
  });
  const load = async () => (await host.loadRemote("moved_remote/Value")).default;

  assert.deepEqual([await load(), await load()], ["v1", "v1"]);
  // A deploy under a new path that removes the old one.
  path = "v2";
  files.delete("/revalidate-moved/v1/remoteEntry.ssr.cjs");
  assert.equal(await load(), "v2");
  assert.deepEqual([v1.evaluations, v2.evaluations], [1, 1]);
});

test("a load that began before an expiry leaves the remote's revalidation pending", async () => {
  const originalNow = Date.now;
  let now = 0;
  Date.now = () => now;
  try {
    const path = "/revalidate-race/remoteEntry.ssr.cjs";
    const container = serveCommonJsRemote(path);
    files.get(path).delayMs = 50;
    const host = commonJsHost("race_revalidate_host", { race_container: container }, 100);
    const load = async () => (await host.loadRemote("race_container/Value")).default;
    assert.equal(await load(), "v1");

    let release;
    container.gate = new Promise((resolve) => (release = resolve));
    now = 50;
    const early = load();
    container.version = "v2";
    now = 100;
    const expired = load();
    // The check is reading the deployed entry.
    await new Promise((resolve) => setTimeout(resolve, 10));
    container.gate = undefined;
    release();
    assert.equal(await early, "v1");
    // Otherwise this would load the container the check is about to replace.
    const later = load();
    assert.deepEqual([await expired, await later], ["v2", "v2"]);
    assert.equal(container.evaluations, 2);
  } finally {
    Date.now = originalNow;
  }
});

test("reloads a container that loads remotes of its own at every expiry", async () => {
  const container = serveCommonJsRemote("/revalidate-nested/remoteEntry.ssr.cjs");
  // The container's own federation instance, as its runtime creates it.
  container.init = () =>
    createInstance({
      name: "nested_container",
      remotes: [{ name: "child", entry: `${origin}/child/remoteEntry.ssr.cjs` }],
    });
  const host = commonJsHost("nested_revalidate_host", { nested_container: container }, 0);

  for (let index = 0; index < 3; index++) await host.loadRemote("nested_container/Value");
  // Its own remotes would otherwise keep their first versions.
  assert.equal(container.evaluations, 3);
});

test("import() does not re-evaluate an unchanged container at each expiry", async () => {
  const container = serveCommonJsRemote("/import-unchanged/remoteEntry.ssr.cjs");
  const host = commonJsHost("import_unchanged_host", { import_unchanged: container }, 0);
  // The bundler runtime an Rsbuild SSR host with the same maxAgeMs bundles.
  const [refresh] = rsbuildFederation({
    federation: { name: "import_unchanged_host", remotes: { import_unchanged: container.entry } },
    server: { ssrEntryLoader: { maxAgeMs: 0 } },
  }).filter(({ name }) => name === "tanstack-start-federation-remote-refresh");
  let patch;
  refresh.setup({ transform: (_, handler) => (patch = handler) });
  const path = join(bundlerRuntimeDist, "remotes.cjs");
  const code = patch({ code: readFileSync(path, "utf8"), resource: path });
  const importCard = bundledImport(path, code, host, "import_unchanged");

  for (let index = 0; index < 10; index++) {
    assert.deepEqual(await importCard(), { default: "v1" });
  }
  // A static import keeps the first container's modules; a second one would split their state.
  assert.equal(container.evaluations, 1);
  container.version = "v2";
  assert.deepEqual(await importCard(), { default: "v2" });
  assert.equal(container.evaluations, 2);
});

test("allows disabling the CommonJS entry timeout", async () => {
  const entry = serve(
    "/timeout/remoteEntry.ssr.cjs",
    `
      module.exports.remote = {
        init() {},
        async get() {
          return () => ({ default: "loaded" });
        },
      };
    `,
    "text/javascript",
    20,
  );
  const container = await nodeEntryLoader({ fetchTimeoutMs: 0 }).loadEntry({
    origin: {},
    remoteInfo: {
      entry,
      entryGlobalName: "remote",
      name: "timeout_remote",
      type: "commonjs-module",
    },
  });

  assert.equal(typeof container.get, "function");
});

test("bounds CommonJS server-entry responses", async () => {
  const entry = serve(
    "/limits/remoteEntry.ssr.cjs",
    `module.exports.remote = { init() {}, get() {} };`,
  );

  await assert.rejects(
    nodeEntryLoader({ fetchMaxBytes: 16 }).loadEntry({
      origin: {},
      remoteInfo: {
        entry,
        entryGlobalName: "remote",
        name: "limited_remote",
        type: "commonjs-module",
      },
    }),
    (error) => {
      assert.ok(error instanceof RemoteEntryError);
      assert.equal(error.phase, "fetch");
      assert.match(error.cause.message, /exceeds the maximum size of 16 bytes/);
      return true;
    },
  );
});

test("times out CommonJS server-entry responses", async () => {
  const entry = serve(
    "/limits/slow-remoteEntry.ssr.cjs",
    `module.exports.remote = { init() {}, get() {} };`,
    "text/javascript",
    50,
  );

  await assert.rejects(
    nodeEntryLoader({ fetchTimeoutMs: 5 }).loadEntry({
      origin: {},
      remoteInfo: {
        entry,
        entryGlobalName: "remote",
        name: "slow_remote",
        type: "commonjs-module",
      },
    }),
    (error) => {
      assert.ok(error instanceof RemoteEntryError);
      assert.equal(error.phase, "fetch");
      assert.equal(error.code, "TANSTACK-REMOTE-FETCH-TIMEOUT");
      assert.equal(error.retryable, true);
      // The fetch error stays whole, with the abort beneath it.
      assert.equal(error.cause.name, "RemoteFetchError");
      assert.equal(error.cause.code, "TANSTACK-REMOTE-FETCH-TIMEOUT");
      assert.equal(error.cause.cause.name, "AbortError");
      return true;
    },
  );
});

/** A Vite SSR entry that counts its evaluations, and an endpoint that deploys `v2` of it. */
function serveViteRemote(path) {
  let version = "v1";
  const entry = serve(
    `${path}/remoteEntry.ssr.js`,
    () => `
      globalThis.viteEntryEvaluations = (globalThis.viteEntryEvaluations ?? 0) + 1;
      export async function init() {}
      export async function get() {
        return () => ({ default: "${version}" });
      }
    `,
  );
  const deploy = serve(
    `${path}/deploy`,
    () => {
      version = "v2";
      return "";
    },
    "text/plain",
  );
  return { deploy, entry };
}

test("re-imports a Vite SSR entry after maxAgeMs only when it changed", async () => {
  const { deploy, entry } = serveViteRemote("/revalidate-vite");
  const outcome = await runInHost(`
    const { createRequire } = await import("node:module");
    const { createInstance } = createRequire(process.cwd() + "/package.json")(
      "@module-federation/runtime",
    );
    const host = createInstance({
      name: "revalidate_vite_host",
      remotes: [{ name: "revalidate_vite_remote", entry: ${JSON.stringify(entry)}, type: "module" }],
      plugins: [loader({ maxAgeMs: 0 })],
    });
    const load = () => host.loadRemote("revalidate_vite_remote/Value");
    const first = await load();
    // Node cannot unload ES modules: importing an unchanged entry again only adds to the heap.
    const unchanged = [await load(), await load()];
    const evaluationsBeforeDeploy = globalThis.viteEntryEvaluations;
    await fetch(${JSON.stringify(deploy)});
    const second = await load();
    const evaluations = globalThis.viteEntryEvaluations;
    console.log(JSON.stringify({ first, unchanged, evaluationsBeforeDeploy, second, evaluations }));
  `);
  assert.deepEqual(outcome, {
    first: { default: "v1" },
    unchanged: [{ default: "v1" }, { default: "v1" }],
    evaluationsBeforeDeploy: 1,
    second: { default: "v2" },
    evaluations: 2,
  });
});

test("loads a Vite SSR entry while its version is read", async () => {
  const path = "/revalidate-vite-parallel";
  const { entry } = serveViteRemote(path);
  const file = files.get(`${path}/remoteEntry.ssr.js`);
  const source = file.body;
  // Answers only once the loader's own request arrives next to the read.
  let fetches = 0;
  let bothSent;
  const both = new Promise((resolve) => (bothSent = resolve));
  file.body = () => {
    if (++fetches === 2) bothSent();
    return both.then(source);
  };
  const outcome = await runInHost(`
    const { createRequire } = await import("node:module");
    const { createInstance } = createRequire(process.cwd() + "/package.json")(
      "@module-federation/runtime",
    );
    const host = createInstance({
      name: "parallel_vite_host",
      remotes: [{ name: "parallel_vite_remote", entry: ${JSON.stringify(entry)}, type: "module" }],
      plugins: [loader({ maxAgeMs: 0, fetchTimeoutMs: 1000 })],
    });
    const load = () => host.loadRemote("parallel_vite_remote/Value");
    const values = [await load(), await load()];
    console.log(JSON.stringify({ values, evaluations: globalThis.viteEntryEvaluations }));
  `);
  // The read completed, so the unchanged remote is kept.
  assert.deepEqual(outcome, { values: [{ default: "v1" }, { default: "v1" }], evaluations: 1 });
});

test("re-imports a Vite remote declared by its remoteEntry.js at every expiry", async () => {
  const { deploy } = serveViteRemote("/revalidate-vite-browser-entry");
  // The loader finds remoteEntry.ssr.js next to it, so a deploy can leave this file unchanged.
  const entry = serve("/revalidate-vite-browser-entry/remoteEntry.js", "export {};");
  const outcome = await runInHost(`
    const { createRequire } = await import("node:module");
    const { createInstance } = createRequire(process.cwd() + "/package.json")(
      "@module-federation/runtime",
    );
    const host = createInstance({
      name: "browser_entry_vite_host",
      remotes: [{ name: "browser_entry_vite_remote", entry: ${JSON.stringify(entry)}, type: "module" }],
      plugins: [loader({ maxAgeMs: 0 })],
    });
    const first = await host.loadRemote("browser_entry_vite_remote/Value");
    await fetch(${JSON.stringify(deploy)});
    const second = await host.loadRemote("browser_entry_vite_remote/Value");
    console.log(JSON.stringify({ first, second }));
  `);
  assert.deepEqual(outcome, {
    first: { default: "v1" },
    second: { default: "v2" },
  });
});

test("reads an expired Vite remote once, and keeps and reports it while it is unreachable", async () => {
  const path = "/revalidate-vite-reads";
  const { deploy, entry } = serveViteRemote(path);
  const outage = serve(
    `${path}/outage`,
    () => {
      files.delete(`${path}/remoteEntry.ssr.js`);
      return "";
    },
    "text/plain",
  );
  const outcome = await runInHost(`
    const { createRequire } = await import("node:module");
    const { createInstance } = createRequire(process.cwd() + "/package.json")(
      "@module-federation/runtime",
    );
    const events = [];
    const onError = ({ code, phase, remote, status, url }) =>
      events.push({ code, phase, remote, status, url });
    const host = createInstance({
      name: "reads_vite_host",
      remotes: [{ name: "reads_vite_remote", entry: ${JSON.stringify(entry)}, type: "module" }],
      plugins: [loader({ maxAgeMs: 0, onError })],
    });
    const load = () => host.loadRemote("reads_vite_remote/Value");
    await load();
    await fetch(${JSON.stringify(deploy)});
    const deployed = await load();
    await fetch(${JSON.stringify(outage)});
    const unreachable = await load();
    console.log(JSON.stringify({ deployed, unreachable, events }));
  `);
  const remoteRequests = requests.filter((request) => request.startsWith(path));
  const entryRequests = (from, to) =>
    remoteRequests
      .slice(
        remoteRequests.indexOf(`${path}/${from}`),
        to && remoteRequests.indexOf(`${path}/${to}`),
      )
      .filter((request) => request === `${path}/remoteEntry.ssr.js`).length;
  assert.deepEqual(outcome, {
    deployed: { default: "v2" },
    unreachable: { default: "v2" },
    events: [
      {
        code: "TANSTACK-REMOTE-FETCH-HTTP",
        phase: "fetch",
        remote: "reads_vite_remote",
        status: 404,
        url: entry,
      },
    ],
  });
  // The check at expiry reads the entry, and the loader fetches it: one read, not two.
  assert.deepEqual([entryRequests("deploy", "outage"), entryRequests("outage")], [2, 1]);
});

test("revalidates a Vite remote that Rsbuild registers from its manifest", async () => {
  const { deploy } = serveViteRemote("/revalidate-vite-manifest");
  const manifest = serve(
    "/revalidate-vite-manifest/mf-manifest.json",
    JSON.stringify({
      id: "manifest_vite_remote",
      name: "manifest_vite_remote",
      metaData: {
        name: "manifest_vite_remote",
        type: "app",
        globalName: "manifest_vite_remote",
        publicPath: "auto",
        buildInfo: { buildVersion: "1.0.0", buildName: "manifest_vite_remote" },
        remoteEntry: { name: "remoteEntry.js", path: "", type: "module" },
        ssrRemoteEntry: { name: "remoteEntry.ssr.js", path: "", type: "module" },
        types: { path: "", name: "", zip: "", api: "" },
      },
      shared: [],
      remotes: [],
      exposes: [
        {
          id: "manifest_vite_remote:Value",
          name: "Value",
          path: "./Value",
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
    }),
    "application/json",
  );
  const outcome = await runInHost(`
    const { createRequire } = await import("node:module");
    const { createInstance } = createRequire(process.cwd() + "/package.json")(
      "@module-federation/runtime",
    );
    const host = createInstance({
      name: "manifest_vite_host",
      // "manifest_vite_remote@…/mf-manifest.json" as Rsbuild registers it: without a type.
      remotes: [{
        alias: "manifest_vite_remote",
        name: "manifest_vite_remote",
        entry: ${JSON.stringify(manifest)},
        shareScope: "default",
      }],
      plugins: [loader({ maxAgeMs: 0 })],
    });
    const first = await host.loadRemote("manifest_vite_remote/Value");
    // Only the server entry changes; the manifest stays the same.
    await fetch(${JSON.stringify(deploy)});
    const second = await host.loadRemote("manifest_vite_remote/Value");
    console.log(JSON.stringify({ first, second }));
  `);
  assert.deepEqual(outcome, {
    first: { default: "v1" },
    second: { default: "v2" },
  });
});

test("reports which step failed and keeps the cause", async () => {
  const events = [];
  await assert.rejects(
    nodeEntryLoader({
      async onError(event) {
        events.push(event);
        throw new Error("reporter failed");
      },
    }).loadEntry({
      origin: {},
      remoteInfo: {
        entry: `${origin}/missing/remoteEntry.ssr.cjs`,
        entryGlobalName: "remote",
        name: "remote",
        type: "commonjs-module",
      },
    }),
    (error) => {
      assert.ok(error instanceof RemoteEntryError);
      assert.equal(error.phase, "fetch");
      assert.equal(error.remote, "remote");
      assert.equal(error.url, `${origin}/missing/remoteEntry.ssr.cjs`);
      assert.match(error.cause.message, /HTTP 404/);
      return true;
    },
  );
  assert.equal(events.length, 1);
  assert.deepEqual(
    {
      code: events[0].code,
      phase: events[0].phase,
      retryable: events[0].retryable,
      status: events[0].status,
      url: events[0].url,
    },
    {
      code: "TANSTACK-REMOTE-FETCH-HTTP",
      phase: "fetch",
      retryable: false,
      status: 404,
      url: `${origin}/missing/remoteEntry.ssr.cjs`,
    },
  );

  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const offline = `http://127.0.0.1:${closed.address().port}/remoteEntry.ssr.cjs`;
  await new Promise((resolve) => closed.close(resolve));
  await assert.rejects(loadEntry(offline), { name: "RemoteEntryError", phase: "fetch" });

  const throwing = serve("/throws/remoteEntry.ssr.cjs", 'throw new Error("container failed");');
  await assert.rejects(loadEntry(throwing), (error) => {
    assert.equal(error.phase, "evaluate");
    assert.equal(error.cause.message, "container failed");
    return true;
  });

  const empty = serve("/empty/remoteEntry.ssr.cjs", "module.exports = {};");
  await assert.rejects(loadEntry(empty), {
    message: /did not export a federation container/,
    phase: "evaluate",
  });
});

test("leaves other entries to the federation runtime", async () => {
  assert.equal(await loadEntry(`${origin}/remoteEntry.js`, "global"), undefined);
  assert.equal(await loadEntry("/local/remoteEntry.ssr.cjs"), undefined);
});

test("Vite remotes ask for @module-federation/vite when the host lacks it", () => {
  const app = mkdtempSync(join(tmpdir(), "mf-tanstack-host-"));
  try {
    const script = join(app, "server.mjs");
    writeFileSync(
      script,
      `
        const { default: loader } = await import(${JSON.stringify(loaderUrl)});
        const remoteInfo = { entry: "http://127.0.0.1:9/remoteEntry.ssr.js", name: "vite_remote", type: "module" };
        const origin = { name: "host", options: { shared: {} }, shareScopeMap: {} };
        try {
          await loader().loadEntry({ origin, remoteInfo });
        } catch (error) {
          console.log(JSON.stringify({ message: error.message, phase: error.phase }));
        }
      `,
    );
    const result = spawnSync(process.execPath, [script], { cwd: app, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const error = JSON.parse(result.stdout);
    assert.equal(error.phase, "loader");
    assert.match(error.message, /Add @module-federation\/vite to the host's dependencies/);
  } finally {
    rmSync(app, { force: true, recursive: true });
  }
});

test("resolves a transitive Router core package from the Router package root", () => {
  const app = mkdtempSync(join(tmpdir(), "mf-tanstack-transitive-"));
  try {
    const routerRequire = createRequire(join(root, "apps", "rsbuild-ssr-host", "package.json"));
    const routerEntry = routerRequire.resolve("@tanstack/react-router");
    const routerPackage = resolve(dirname(routerEntry), "../..");
    const routerPackageRequire = createRequire(join(routerPackage, "package.json"));
    const routerLink = join(app, "node_modules", "@tanstack", "react-router");
    mkdirSync(dirname(routerLink), { recursive: true });
    symlinkSync(routerPackage, routerLink, "dir");
    writeFileSync(join(app, "package.json"), JSON.stringify({ private: true }));

    const script = join(app, "server.mjs");
    writeFileSync(
      script,
      `const { default: loader } = await import(${JSON.stringify(loaderUrl)});
       let registered;
       loader().apply({
         name: "host",
         options: { shared: {} },
         registerShared(shared) { registered = shared; },
       });
       console.log(JSON.stringify({
         router: registered?.["@tanstack/react-router"]?.version,
         routerCore: registered?.["@tanstack/router-core"]?.version,
       }));`,
    );
    const result = spawnSync(process.execPath, [script], { cwd: app, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      router: routerRequire("@tanstack/react-router/package.json").version,
      routerCore: routerPackageRequire("@tanstack/router-core/package.json").version,
    });
  } finally {
    rmSync(app, { force: true, recursive: true });
  }
});

/**
 * Runs `body` as an ES module in the Rsbuild SSR example host, which depends on
 * @module-federation/vite and React, and returns the JSON it logs last. It runs in a child
 * process so the loader's module registrations stay out of this one.
 */
async function runInHost(body) {
  const app = join(root, "apps", "rsbuild-ssr-host");
  const directory = mkdtempSync(join(tmpdir(), "mf-tanstack-host-"));
  try {
    const script = join(directory, "server.mjs");
    writeFileSync(
      script,
      `const { default: loader } = await import(${JSON.stringify(loaderUrl)});\n${body}`,
    );
    // Asynchronous, so this process's test server can answer the child.
    const { stdout } = await promisify(execFile)(process.execPath, [script], { cwd: app });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

test("Vite remotes resolve node_modules React to the host's own instance", async () => {
  const outcome = await runInHost(`
    import { createRequire } from "node:module";
    const hostReact = { version: "host" };
    const unused = { version: "not loaded" };
    const origin = {
      name: "host",
      options: { shared: {} },
      shareScopeMap: {
        default: {
          react: { "19.3.0": { from: "host", loaded: true, lib: () => hostReact } },
          "react-dom": { "19.3.0": { from: "host", lib: () => unused } },
        },
      },
    };
    // A closed port: the load fails, after the host's modules are registered.
    const remoteInfo = { entry: "http://127.0.0.1:9/remoteEntry.js", name: "vite_remote", type: "module" };
    const phase = await loader().loadEntry({ origin, remoteInfo }).catch((error) => error.phase);
    const appRequire = createRequire(process.cwd() + "/package.json");
    console.log(JSON.stringify({
      phase,
      react: appRequire("react") === hostReact,
      reactDom: appRequire("react-dom") === unused,
    }));
  `);
  assert.deepEqual(outcome, { phase: "fetch", react: true, reactDom: false });
});

test("Vite remotes report a reachable remote without a server entry", async () => {
  // A Vite remote built without a server entry: its manifest lists no ssrRemoteEntry.
  const entry = serve("/no-ssr/remoteEntry.js", "export {};");
  serve(
    "/no-ssr/mf-manifest.json",
    JSON.stringify({
      exposes: [],
      metaData: { remoteEntry: { name: "remoteEntry.js", path: "" } },
    }),
    "application/json",
  );
  const outcome = await runInHost(`
    const origin = { name: "host", options: { shared: {} }, shareScopeMap: {} };
    const remoteInfo = { entry: ${JSON.stringify(entry)}, name: "vite_remote", type: "module" };
    const error = await loader().loadEntry({ origin, remoteInfo }).catch((error) => error);
    console.log(JSON.stringify({ message: error.message, phase: error.phase }));
  `);
  assert.equal(outcome.phase, "loader");
  assert.match(outcome.message, /could not load the server entry of remote "vite_remote"/);
});

test("Vite remotes classify fetch failures by what the remote answered", async () => {
  const outcome = await runInHost(`
    const origin = { name: "host", options: { shared: {} }, shareScopeMap: {} };
    const load = (entry) =>
      loader()
        .loadEntry({ origin, remoteInfo: { entry, name: "vite_remote", type: "module" } })
        .catch(({ code, phase, retryable }) => ({ code, phase, retryable }));
    console.log(JSON.stringify({
      // A closed port: the remote is down.
      down: await load("http://127.0.0.1:9/remoteEntry.js"),
      missing: await load(${JSON.stringify(`${origin}/vite-missing/remoteEntry.js`)}),
    }));
  `);
  assert.deepEqual(outcome.down, {
    code: "TANSTACK-REMOTE-FETCH-NETWORK",
    phase: "fetch",
    retryable: true,
  });
  assert.deepEqual(outcome.missing, {
    code: "TANSTACK-REMOTE-FETCH-HTTP",
    phase: "fetch",
    retryable: false,
  });
});

test("Vite remote failures are reported once with HTTP metadata", async () => {
  const outcome = await runInHost(`
    const events = [];
    const origin = { name: "host", options: { shared: {} }, shareScopeMap: {} };
    const error = await loader({ onError: (event) => events.push({
      code: event.code,
      phase: event.phase,
      retryable: event.retryable,
      status: event.status,
      url: event.url,
    }) }).loadEntry({
      origin,
      remoteInfo: { entry: ${JSON.stringify(`${origin}/vite-missing-observed/remoteEntry.js`)}, name: "vite_remote", type: "module" },
    }).catch((error) => error);
    console.log(JSON.stringify({ error: error.code, events }));
  `);
  assert.equal(outcome.error, "TANSTACK-REMOTE-FETCH-HTTP");
  assert.deepEqual(outcome.events, [
    {
      code: "TANSTACK-REMOTE-FETCH-HTTP",
      phase: "fetch",
      retryable: false,
      status: 404,
      url: `${origin}/vite-missing-observed/remoteEntry.js`,
    },
  ]);
});

test("getRemoteStylesheets resolves an expose's CSS from its manifest", async () => {
  const manifest = (publicPath) =>
    JSON.stringify({
      exposes: [
        {
          assets: { css: { async: ["assets/lazy.css"], sync: ["assets/card.css"] } },
          name: "Card",
          path: "./Card",
        },
      ],
      metaData: { publicPath },
    });

  const auto = serve("/auto/mf-manifest.json", manifest("auto"), "application/json");
  assert.deepEqual(await getRemoteStylesheets(auto, "./Card"), [
    `${origin}/auto/assets/card.css`,
    `${origin}/auto/assets/lazy.css`,
  ]);
  assert.deepEqual(await getRemoteStylesheets(auto, "Card"), [
    `${origin}/auto/assets/card.css`,
    `${origin}/auto/assets/lazy.css`,
  ]);
  await assert.rejects(getRemoteStylesheets(auto, "./Missing"), /does not expose "\.\/Missing"/);

  const cdn = serve(
    "/cdn/mf-manifest.json",
    manifest("https://cdn.test/remote/"),
    "application/json",
  );
  assert.deepEqual(await getRemoteStylesheets(cdn, "./Card"), [
    "https://cdn.test/remote/assets/card.css",
    "https://cdn.test/remote/assets/lazy.css",
  ]);
});

test("resolves stylesheet manifests from Vite and Rsbuild remote identities", async () => {
  const viteManifest = JSON.stringify({
    exposes: [
      {
        assets: { css: { sync: ["assets/card.css"] } },
        name: "StatusCard",
        path: "./StatusCard",
      },
    ],
    metaData: { publicPath: "auto" },
  });
  const rsbuildManifest = viteManifest.replaceAll("StatusCard", "Card");
  serve("/resolver/vite/mf-manifest.json", viteManifest, "application/json");
  serve("/resolver/rsbuild/mf-manifest.json", rsbuildManifest, "application/json");

  const viteResolver = createRemoteStylesheetResolver({
    vite_remote: {
      entry: `${origin}/resolver/vite/remoteEntry.js`,
      name: "vite_remote",
    },
  });
  assert.deepEqual(
    await getRemoteStylesheets("vite_remote/StatusCard", {
      resolveRemote: viteResolver,
    }),
    [`${origin}/resolver/vite/assets/card.css`],
  );

  const rsbuildResolver = createRemoteStylesheetResolver({
    rsbuild_remote: `rsbuild_remote@${origin}/resolver/rsbuild/mf-manifest.json`,
  });
  assert.deepEqual(
    await getRemoteStylesheets("rsbuild_remote/./Card", {
      resolveRemote: rsbuildResolver,
    }),
    [`${origin}/resolver/rsbuild/assets/card.css`],
  );

  const externalResolver = createRemoteStylesheetResolver({
    external_remote: { external: `${origin}/resolver/rsbuild/mf-manifest.json` },
  });
  assert.deepEqual(
    await getRemoteStylesheets("external_remote/Card", { resolveRemote: externalResolver }),
    [`${origin}/resolver/rsbuild/assets/card.css`],
  );

  const arrayResolver = createRemoteStylesheetResolver([
    { array_remote: `array_remote@${origin}/resolver/rsbuild/mf-manifest.json` },
  ]);
  assert.deepEqual(
    await getRemoteStylesheets("array_remote/Card", { resolveRemote: arrayResolver }),
    [`${origin}/resolver/rsbuild/assets/card.css`],
  );

  const aliasResolver = createRemoteStylesheetResolver({
    keyed_remote: {
      alias: "catalog",
      entry: `${origin}/resolver/vite/mf-manifest.json`,
      name: "vite_remote",
    },
  });
  assert.deepEqual(
    await getRemoteStylesheets("catalog/StatusCard", { resolveRemote: aliasResolver }),
    [`${origin}/resolver/vite/assets/card.css`],
  );

  const customManifestResolver = createRemoteStylesheetResolver(
    {
      custom_remote: {
        entry: `${origin}/resolver/custom/remoteEntry.js`,
        name: "custom_remote",
      },
    },
    { resolveManifestUrl: () => `${origin}/resolver/vite/mf-manifest.json` },
  );
  assert.deepEqual(
    await getRemoteStylesheets("custom_remote/StatusCard", {
      resolveRemote: customManifestResolver,
    }),
    [`${origin}/resolver/vite/assets/card.css`],
  );

  const signedEntryResolver = createRemoteStylesheetResolver({
    signed_remote: {
      entry: `${origin}/resolver/signed/remoteEntry.js?token=abc#fragment`,
      name: "signed_remote",
    },
  });
  assert.equal(
    (await signedEntryResolver("signed_remote/Card")).manifestUrl,
    `${origin}/resolver/signed/mf-manifest.json?token=abc#fragment`,
  );

  // Only the path decides whether an entry is already a manifest.
  const jsonQueryResolver = createRemoteStylesheetResolver({
    json_query: `${origin}/resolver/query/remoteEntry.js?v=build.json`,
    manifest_query: `${origin}/resolver/query/custom-manifest.json?v=1#hash`,
    relative: "/resolver/query/remoteEntry.js?next=a.json",
    fallbacks: [
      `fallbacks@${origin}/resolver/first/remoteEntry.js`,
      "fallbacks@https://b.test/x.js",
    ],
  });
  assert.equal(
    (await jsonQueryResolver("json_query/Card")).manifestUrl,
    `${origin}/resolver/query/mf-manifest.json?v=build.json`,
  );
  assert.equal(
    (await jsonQueryResolver("manifest_query/Card")).manifestUrl,
    `${origin}/resolver/query/custom-manifest.json?v=1#hash`,
  );
  assert.equal(
    (await jsonQueryResolver("relative/Card")).manifestUrl,
    "/resolver/query/mf-manifest.json?next=a.json",
  );
  // A remote with fallback entries resolves stylesheets from the first one.
  assert.equal(
    (await jsonQueryResolver("fallbacks/Card")).manifestUrl,
    `${origin}/resolver/first/mf-manifest.json`,
  );
});

test("server remotes fetch manifests internally but link stylesheets from public URLs", async () => {
  const manifest = (publicPath) =>
    JSON.stringify({
      exposes: [
        {
          assets: { css: { async: ["static/css/lazy.css"], sync: ["static/css/card.css"] } },
          name: "Card",
          path: "./Card",
        },
      ],
      metaData: { publicPath },
    });
  // The test server stands in for the internal address only the host's server reaches.
  const internalAuto = serve(
    "/internal/auto/mf-manifest.json",
    manifest("auto"),
    "application/json",
  );
  const internalRooted = serve(
    "/internal/rooted/mf-manifest.json",
    manifest("/assets/"),
    "application/json",
  );
  const fetches = (path) => requests.filter((request) => request === path).length;

  const resolver = createRemoteStylesheetResolver(
    {
      catalog: `catalog@${internalAuto}`,
      rooted: { entry: `${origin}/internal/rooted/remoteEntry.js`, name: "rooted" },
      renamed: `shop@${internalAuto}`,
      internal_only: `internal_only@${internalAuto}`,
    },
    {
      publicRemotes: {
        catalog: "catalog@https://catalog.example.test/mf-manifest.json",
        rooted: { entry: "https://rooted.example.test/app/remoteEntry.js", name: "rooted" },
        // Keyed differently: `shop/Card` names both remotes by name.
        storefront: "shop@https://shop.example.test/remote/mf-manifest.json",
      },
    },
  );

  assert.deepEqual(await resolver("catalog/Card"), {
    expose: "./Card",
    manifestUrl: internalAuto,
    publicManifestUrl: "https://catalog.example.test/mf-manifest.json",
  });
  assert.deepEqual(await getRemoteStylesheets("catalog/Card", { resolveRemote: resolver }), [
    "https://catalog.example.test/static/css/card.css",
    "https://catalog.example.test/static/css/lazy.css",
  ]);
  assert.equal(fetches("/internal/auto/mf-manifest.json"), 1);

  // A root-relative publicPath resolves against the public origin too.
  assert.deepEqual(await getRemoteStylesheets("rooted/Card", { resolveRemote: resolver }), [
    "https://rooted.example.test/assets/static/css/card.css",
    "https://rooted.example.test/assets/static/css/lazy.css",
  ]);
  assert.equal(fetches("/internal/rooted/mf-manifest.json"), 1);
  assert.equal(
    (await resolver("rooted/Card")).manifestUrl,
    internalRooted,
    "the manifest is still fetched from the server's remote",
  );

  assert.deepEqual(await getRemoteStylesheets("shop/Card", { resolveRemote: resolver }), [
    "https://shop.example.test/remote/static/css/card.css",
    "https://shop.example.test/remote/static/css/lazy.css",
  ]);

  // Without a public counterpart, links resolve against the fetched manifest, as before.
  assert.deepEqual(await resolver("internal_only/Card"), {
    expose: "./Card",
    manifestUrl: internalAuto,
  });
  assert.deepEqual(await getRemoteStylesheets("internal_only/Card", { resolveRemote: resolver }), [
    `${origin}/internal/auto/static/css/card.css`,
    `${origin}/internal/auto/static/css/lazy.css`,
  ]);
  // Every lookup above shares one cached fetch of the internal manifest.
  assert.equal(fetches("/internal/auto/mf-manifest.json"), 1);

  // A custom manifest policy applies to the server and the public remote alike.
  serve("/internal/custom/custom-manifest.json", manifest("auto"), "application/json");
  const customResolver = createRemoteStylesheetResolver(
    { custom: `custom@${origin}/internal/custom/remoteEntry.js` },
    {
      publicRemotes: { custom: "custom@https://custom.example.test/remote/remoteEntry.js" },
      resolveManifestUrl: ({ entry }) => entry.replace(/remoteEntry\.js$/, "custom-manifest.json"),
    },
  );
  assert.deepEqual(await customResolver("custom/Card"), {
    expose: "./Card",
    manifestUrl: `${origin}/internal/custom/custom-manifest.json`,
    publicManifestUrl: "https://custom.example.test/remote/custom-manifest.json",
  });
  assert.deepEqual(await getRemoteStylesheets("custom/Card", { resolveRemote: customResolver }), [
    "https://custom.example.test/remote/static/css/card.css",
    "https://custom.example.test/remote/static/css/lazy.css",
  ]);

  // A hand-written resolver can return the public URL directly.
  assert.deepEqual(
    await getRemoteStylesheets("any/Card", {
      resolveRemote: () => ({
        expose: "./Card",
        manifestUrl: internalAuto,
        publicManifestUrl: "https://cdn.example.test/catalog/mf-manifest.json",
      }),
    }),
    [
      "https://cdn.example.test/catalog/static/css/card.css",
      "https://cdn.example.test/catalog/static/css/lazy.css",
    ],
  );
});

test("server stylesheet links follow the browser remote the specifier names", async () => {
  const internal = serve(
    "/paired/mf-manifest.json",
    JSON.stringify({
      exposes: [{ assets: { css: { sync: ["card.css"] } }, name: "Card", path: "./Card" }],
      metaData: { publicPath: "auto" },
    }),
    "application/json",
  );
  // The server's key `shop` names the browser's `storefront` remote, but `catalog/Card` loads
  // from the browser's `catalog` remote.
  const resolver = createRemoteStylesheetResolver(
    { shop: `catalog@${internal}` },
    {
      publicRemotes: {
        storefront: "shop@https://shop.example.test/mf-manifest.json",
        catalog: "catalog@https://catalog.example.test/mf-manifest.json",
      },
    },
  );
  assert.deepEqual(await getRemoteStylesheets("catalog/Card", { resolveRemote: resolver }), [
    "https://catalog.example.test/card.css",
  ]);
  assert.deepEqual(await getRemoteStylesheets("shop/Card", { resolveRemote: resolver }), [
    "https://shop.example.test/card.css",
  ]);
});

test("a browser remote without an absolute http(s) URL links from the server's remote", async () => {
  const manifest = (publicPath) =>
    JSON.stringify({
      exposes: [
        { assets: { css: { sync: ["static/css/card.css"] } }, name: "Card", path: "./Card" },
      ],
      metaData: { publicPath },
    });
  const manifestUrl = serve("/fallback/mf-manifest.json", manifest("auto"), "application/json");
  const serverLinks = [`${origin}/fallback/static/css/card.css`];
  const linksFor = (publicRemote, options = {}, url = manifestUrl) =>
    getRemoteStylesheets("catalog/Card", {
      resolveRemote: createRemoteStylesheetResolver(
        { catalog: `catalog@${url}` },
        { publicRemotes: { catalog: publicRemote }, ...options },
      ),
    });

  // Entries whose URL only the browser knows, relative ones, and non-http(s) ones.
  for (const publicRemote of [
    "promise new Promise((resolve) => resolve(window.catalog))",
    "catalog@[window.catalogUrl]/remoteEntry.js",
    "catalog@https://cdn.example.test/[window.catalogVersion]/remoteEntry.js",
    "catalog@/catalog/mf-manifest.json",
    "catalog@//cdn.example.test/catalog/mf-manifest.json",
    { entry: "./remoteEntry.js", name: "catalog" },
    { entry: "localhost:3001/remoteEntry.js", name: "catalog" },
  ]) {
    assert.deepEqual(await linksFor(publicRemote), serverLinks, JSON.stringify(publicRemote));
  }
  // A manifest policy that gives the browser's remote no URL, or fails for it.
  for (const resolveManifestUrl of [
    ({ entry }) => (entry.startsWith(origin) ? manifestUrl : ""),
    ({ entry }) => {
      if (!entry.startsWith(origin)) throw new TypeError("not a server entry");
      return manifestUrl;
    },
  ]) {
    assert.deepEqual(
      await linksFor("catalog@https://catalog.example.test/remoteEntry.js", { resolveManifestUrl }),
      serverLinks,
    );
  }
  // A hand-written resolver's empty public URL means none was given.
  assert.deepEqual(
    await getRemoteStylesheets("catalog/Card", {
      resolveRemote: () => ({ expose: "./Card", manifestUrl, publicManifestUrl: "" }),
    }),
    serverLinks,
  );

  // A relative browser entry keeps the server manifest's absolute publicPath, as before.
  const cdnManifest = serve(
    "/fallback-cdn/mf-manifest.json",
    manifest("https://cdn.example.test/catalog/"),
    "application/json",
  );
  assert.deepEqual(await linksFor("catalog@/catalog/mf-manifest.json", {}, cdnManifest), [
    "https://cdn.example.test/catalog/static/css/card.css",
  ]);
  // An IPv6 host is an absolute URL, not a template.
  assert.deepEqual(await linksFor("catalog@http://[::1]:3001/catalog/mf-manifest.json"), [
    "http://[::1]:3001/catalog/static/css/card.css",
  ]);
});

test("a specifier names a remote by key before name, as the bundler does", async () => {
  const internal = serve(
    "/by-key/mf-manifest.json",
    JSON.stringify({
      exposes: [{ assets: { css: { sync: ["card.css"] } }, name: "Card", path: "./Card" }],
      metaData: { publicPath: "auto" },
    }),
    "application/json",
  );
  // `a` is named `b`, and `b` is named `c`: `b/Card` imports the remote under the key `b`.
  const resolver = createRemoteStylesheetResolver(
    { a: `b@${origin}/elsewhere/mf-manifest.json`, b: `c@${internal}` },
    {
      publicRemotes: {
        a: "b@https://pub-b.example.test/mf-manifest.json",
        b: "c@https://pub-c.example.test/mf-manifest.json",
      },
    },
  );
  assert.deepEqual(await resolver("b/Card"), {
    expose: "./Card",
    manifestUrl: internal,
    publicManifestUrl: "https://pub-c.example.test/mf-manifest.json",
  });
  assert.deepEqual(await getRemoteStylesheets("b/Card", { resolveRemote: resolver }), [
    "https://pub-c.example.test/card.css",
  ]);
});

test("a hand-written public manifest URL that cannot be linked from falls back", async () => {
  const manifestUrl = serve(
    "/hand-written/mf-manifest.json",
    JSON.stringify({
      exposes: [{ assets: { css: { sync: ["card.css"] } }, name: "Card", path: "./Card" }],
      metaData: { publicPath: "auto" },
    }),
    "application/json",
  );
  for (const publicManifestUrl of [
    "/catalog/mf-manifest.json",
    "https://cdn.example.test/[window.v]/mf-manifest.json",
  ]) {
    assert.deepEqual(
      await getRemoteStylesheets("catalog/Card", {
        resolveRemote: () => ({ expose: "./Card", manifestUrl, publicManifestUrl }),
      }),
      [`${origin}/hand-written/card.css`],
      publicManifestUrl,
    );
  }
});

test("reports identity resolution failures without hiding them", async () => {
  const errors = [];
  const resolver = createRemoteStylesheetResolver({
    remote: `${origin}/resolver/mf-manifest.json`,
  });

  await assert.rejects(
    getRemoteStylesheets("missing/Card", {
      onError: (error) => errors.push(error),
      resolveRemote: resolver,
    }),
    (error) => {
      assert.ok(error instanceof RemoteStylesheetResolutionError);
      assert.equal(error.specifier, "missing/Card");
      return true;
    },
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].specifier, "missing/Card");
});

test("deduplicates stylesheet URLs while preserving first declaration order", () => {
  assert.deepEqual(
    dedupeRemoteStylesheets(
      [`${origin}/shared.css`, `${origin}/card.css`],
      [`${origin}/shared.css`, `${origin}/footer.css`],
      [],
    ),
    [`${origin}/shared.css`, `${origin}/card.css`, `${origin}/footer.css`],
  );
});

test("getRemoteStylesheets reuses manifests briefly and retries failures", async () => {
  const path = "/cache/mf-manifest.json";
  const url = `${origin}${path}`;
  const fetches = () => requests.filter((request) => request === path).length;

  await assert.rejects(getRemoteStylesheets(url, "./Card"), /HTTP 404/);
  serve(path, JSON.stringify({ exposes: [{ name: "Card", path: "./Card" }] }), "application/json");
  assert.deepEqual(await getRemoteStylesheets(url, "./Card"), []);
  assert.deepEqual(await getRemoteStylesheets(url, "./Card"), []);
  assert.equal(fetches(), 2, "the failure was retried, the success reused");

  assert.deepEqual(await getRemoteStylesheets(url, "./Card", { maxAgeMs: 0 }), []);
  assert.equal(fetches(), 3, "an expired manifest is fetched again");
});

test("getRemoteStylesheets applies fetch limits and parses JSON through the shared policy", async () => {
  const oversized = serve(
    "/styles/oversized-mf-manifest.json",
    JSON.stringify({ exposes: [] }),
    "application/json",
  );
  await assert.rejects(
    getRemoteStylesheets(oversized, "./Card", { fetchMaxBytes: 8 }),
    /exceeds the maximum size of 8 bytes/,
  );

  const malformed = serve("/styles/malformed-mf-manifest.json", "not-json", "application/json");
  await assert.rejects(
    getRemoteStylesheets(malformed, "./Card"),
    /Could not parse the JSON response/,
  );

  const slow = serve(
    "/styles/slow-mf-manifest.json",
    JSON.stringify({ exposes: [] }),
    "application/json",
    50,
  );
  await assert.rejects(getRemoteStylesheets(slow, "./Card", { fetchTimeoutMs: 5 }), {
    name: "RemoteFetchError",
    code: "TANSTACK-REMOTE-FETCH-TIMEOUT",
  });
});

test("getRemoteStylesheets single-flights in-flight manifests and timestamps successful cache entries", async () => {
  let version = "v1";
  const path = "/styles/concurrent-mf-manifest.json";
  const url = serve(
    path,
    () =>
      JSON.stringify({
        exposes: [{ name: "Card", path: "./Card" }],
        metaData: { publicPath: "auto" },
        version,
      }),
    "application/json",
    20,
  );

  const [first, second] = await Promise.all([
    getRemoteStylesheets(url, "./Card"),
    getRemoteStylesheets(url, "./Card"),
  ]);
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);
  assert.equal(requests.filter((request) => request === path).length, 1);

  version = "v2";
  await getRemoteStylesheets(url, "./Card", { maxAgeMs: 0 });
  assert.equal(requests.filter((request) => request === path).length, 2);
});

/** Server-renders `element` to HTML once every Suspense boundary has settled. */
async function prerender(element) {
  const errors = [];
  const { prelude } = await prerenderToNodeStream(
    createElement(Suspense, { fallback: "fallback" }, element),
    { onError: (error) => void errors.push(error.message) },
  );
  let html = "";
  for await (const chunk of prelude) html += chunk;
  return { errors, html };
}

test("lazyRemote renders the remote, and loads again only after retryAfterMs", async () => {
  let online = false;
  let loads = 0;
  const Card = ({ label }) => createElement("p", null, `card ${label}`);
  const RemoteCard = lazyRemote(
    async () => {
      loads++;
      if (!online) throw new Error("remote offline");
      return { default: Card };
    },
    { retryAfterMs: 100 },
  );

  const offline = await prerender(createElement(RemoteCard, { label: "one" }));
  assert.deepEqual(offline.errors, ["remote offline"]);
  assert.doesNotMatch(offline.html, /card/);
  assert.equal(loads, 1);

  // The remote is back, but the failure stands until retryAfterMs passes.
  online = true;
  const tooSoon = await prerender(createElement(RemoteCard, { label: "two" }));
  assert.deepEqual(tooSoon.errors, ["remote offline"]);
  assert.equal(loads, 1);

  await new Promise((resolve) => setTimeout(resolve, 120));
  const recovered = await prerender(createElement(RemoteCard, { label: "three" }));
  assert.deepEqual(recovered.errors, []);
  assert.match(recovered.html, /card three/);
  assert.equal(loads, 2);

  // A loaded remote is never loaded again.
  online = false;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.match(renderToString(createElement(RemoteCard, { label: "four" })), /card four/);
  assert.equal(loads, 2);
});

/**
 * Streams `element` inside a document shell, as TanStack Start does: the shell flushes as
 * soon as it is ready, so content that suspends arrives later in a hidden segment.
 */
function streamDocument(element) {
  return new Promise((resolve, reject) => {
    let html = "";
    const output = new PassThrough();
    output.on("data", (chunk) => (html += chunk));
    output.on("end", () => resolve(html));
    const page = createElement(
      "html",
      null,
      createElement(
        "body",
        null,
        createElement("h1", null, "host"),
        createElement(Suspense, { fallback: "fallback" }, element),
      ),
    );
    const stream = renderToPipeableStream(page, {
      onShellError: reject,
      onShellReady: () => stream.pipe(output),
    });
  });
}

const hiddenSegment = /<div hidden id="S:|<!--\$\?-->/;

test("lazyRemote.preload lets a streaming server render the remote inline, also after an outage", async () => {
  let online = true;
  let loads = 0;
  const Card = ({ label }) => createElement("p", null, `card ${label}`);
  // A federation runtime answers a macrotask later even for a cached module.
  const remote = () =>
    new Promise((resolve, reject) =>
      setTimeout(() => (online ? resolve({ default: Card }) : reject(new Error("off"))), 1),
    );

  // Without preload, the first render suspends and the card streams in a hidden segment.
  const unloaded = lazyRemote(remote);
  const cold = await streamDocument(createElement(unloaded, { label: "cold" }));
  assert.match(cold, hiddenSegment);
  assert.match(cold, /card cold/);

  // A route loader awaits preload, so the render that follows has the module in hand.
  const RemoteCard = lazyRemote(
    () => {
      loads++;
      return remote();
    },
    { retryAfterMs: 50 },
  );
  online = false;
  await assert.rejects(RemoteCard.preload(), /off/);
  // Preload and render share the failure until retryAfterMs passes.
  await assert.rejects(RemoteCard.preload(), /off/);
  assert.equal(loads, 1);

  online = true;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await RemoteCard.preload()).default, Card);
  assert.equal(loads, 2);
  const recovered = await streamDocument(createElement(RemoteCard, { label: "recovered" }));
  assert.doesNotMatch(recovered, hiddenSegment);
  assert.match(recovered, /<h1>host<\/h1><!--\$--><p>card recovered<\/p><!--\/\$-->/);

  // In a browser, a loaded remote resolves preload without loading again.
  globalThis.window = {};
  try {
    assert.equal((await RemoteCard.preload()).default, Card);
    assert.equal(loads, 2);
  } finally {
    delete globalThis.window;
  }
});

test("lazyRemote.preload refreshes a loaded remote on a server, and keeps it during an outage", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  let version = "v1";
  let loads = 0;
  const RemoteCard = lazyRemote(
    async () => {
      loads++;
      const loaded = version;
      if (loaded === "offline") throw new Error("remote offline");
      return { default: () => createElement("p", null, loaded) };
    },
    { retryAfterMs: 50 },
  );
  const request = async () => {
    await RemoteCard.preload();
    return renderToString(createElement(RemoteCard));
  };

  assert.equal(await request(), "<p>v1</p>");
  version = "v2";
  assert.deepEqual(await Promise.all([request(), request()]), ["<p>v2</p>", "<p>v2</p>"]);
  assert.equal(loads, 2, "concurrent preloads share one load");

  const { mock } = t.mock.method(console, "error", () => {});
  version = "offline";
  assert.equal(await request(), "<p>v2</p>");
  assert.equal(mock.calls[0].arguments[1].message, "remote offline");
  version = "v3";
  assert.equal(await request(), "<p>v2</p>");
  assert.equal(loads, 3, "a failed refresh waits for retryAfterMs");
  now += 50;
  assert.equal(await request(), "<p>v3</p>");
});
