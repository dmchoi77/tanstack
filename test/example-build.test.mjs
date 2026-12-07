import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const viteHostDist = join(root, "apps", "vite-host", "dist");
const viteRemoteDist = join(root, "apps", "vite-remote", "dist");
const rsbuildHostDist = join(root, "apps", "rsbuild-host", "dist");
const rsbuildRemoteDist = join(root, "apps", "rsbuild-remote", "dist");
const rsbuildSsrHostDist = join(root, "apps", "rsbuild-ssr-host", "dist");
const rsbuildSsrRemoteDist = join(root, "apps", "rsbuild-ssr-remote", "dist");
const remoteRequire = createRequire(join(root, "apps", "vite-remote", "package.json"));
const rootRequire = createRequire(join(root, "package.json"));

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readBundleCode(dir) {
  return readdirSync(dir, { recursive: true })
    .filter((file) => /\.[cm]?js$/.test(file))
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
}

test("all TanStack Start apps produce client and server builds", () => {
  for (const [name, dist] of [
    ["Vite host", viteHostDist],
    ["Vite remote", viteRemoteDist],
    ["rsbuild host", rsbuildHostDist],
    ["rsbuild remote", rsbuildRemoteDist],
    ["rsbuild SSR host", rsbuildSsrHostDist],
  ]) {
    assert.ok(existsSync(join(dist, "client", "mf-manifest.json")), `${name} client`);
    const serverEntry = name.startsWith("rsbuild") ? "index.js" : "server.js";
    assert.ok(existsSync(join(dist, "server", serverEntry)), `${name} server`);
  }
});

test("remote publishes browser and server federation entries", () => {
  const client = join(viteRemoteDist, "client");
  assert.ok(existsSync(join(client, "remoteEntry.js")));
  assert.ok(existsSync(join(client, "remoteEntry.ssr.js")));

  const manifest = readJson(join(client, "mf-manifest.json"));
  assert.equal(manifest.name, "tanstack_vite_remote");
  assert.equal(manifest.metaData.remoteEntry.name, "remoteEntry.js");
  assert.equal(manifest.metaData.ssrRemoteEntry.name, "remoteEntry.ssr.js");

  const statusCard = manifest.exposes.find(({ path }) => path === "./StatusCard");
  assert.ok(statusCard, "StatusCard expose is listed");
  assert.ok(statusCard.assets.css.sync.length > 0, "StatusCard CSS is published");
  assert.ok(
    manifest.exposes.find(({ path }) => path === "./RouterCard"),
    "RouterCard expose is listed",
  );

  for (const dependency of ["react", "react-dom"]) {
    const shared = manifest.shared.find(({ name }) => name === dependency);
    assert.equal(shared?.singleton, true, `${dependency} is a singleton`);
  }
  for (const [dependency, version] of [
    ["@tanstack/react-router", remoteRequire("@tanstack/react-router/package.json").version],
    ["@tanstack/router-core", remoteRequire("@tanstack/router-core/package.json").version],
  ]) {
    const shared = manifest.shared.find(({ name }) => name === dependency);
    assert.equal(shared?.singleton, true, `${dependency} is a singleton`);
    assert.equal(shared?.requiredVersion, version, `${dependency} is pinned`);
  }
});

test("Rsbuild remote's published server container calls its server functions", () => {
  const client = join(rsbuildSsrRemoteDist, "client");
  const manifest = readJson(join(client, "mf-manifest.json"));
  assert.ok(manifest.exposes.find(({ path }) => path === "./serverFunctions"));

  // The Node container ships with the browser assets, so a handler compiled into it would
  // be public. TanStack Start replaces each handler with an RPC caller instead.
  const container = [
    readFileSync(join(client, "remoteEntry.ssr.cjs"), "utf8"),
    readBundleCode(join(client, "ssr")),
  ].join("\n");
  assert.doesNotMatch(container, /Answered by the Rsbuild remote's server/);
  assert.match(container, /createSsrRpc\("[0-9a-f]{64}"\)/);
  // Hosts route the remote's calls by its namespaced server function base.
  assert.ok(container.includes('"/_federation/tanstack_rsbuild_ssr_remote/_serverFn/"'));
});

test("Vite remote's published SSR entry calls its server functions", () => {
  const client = join(viteRemoteDist, "client");
  const manifest = readJson(join(client, "mf-manifest.json"));
  assert.ok(manifest.exposes.find(({ path }) => path === "./serverFunctions"));

  // The SSR entry ships with the browser assets, so a handler compiled into it would be
  // public. TanStack Start replaces each handler with an RPC caller instead, and the
  // handler stays in the remote's own server output.
  const published = readBundleCode(client);
  assert.doesNotMatch(published, /Answered by the Vite remote's server/);
  assert.match(published, /createSsrRpc\("[0-9a-f]{64}"\)/);
  assert.ok(published.includes('"/_federation/tanstack_vite_remote/_serverFn/"'));
  assert.match(
    readBundleCode(join(viteRemoteDist, "server")),
    /Answered by the Vite remote's server/,
  );
});

// Each remote's exposed `./serverFunctions` defines server-only code, which the browser build
// leaves out. So must the public SSR container in `dist/client`; the remote's server keeps it.
for (const [bundler, dist] of [
  ["Vite", viteRemoteDist],
  ["Rsbuild", rsbuildSsrRemoteDist],
]) {
  test(`${bundler} remote publishes no server-only code with its SSR container`, () => {
    const server = readBundleCode(join(dist, "server"));
    const published = readBundleCode(join(dist, "client"));
    for (const probe of ["server-only", "isomorphic", "middleware"]) {
      const marker = `${bundler} remote ${probe} probe`;
      assert.ok(server.includes(marker), `the remote's server keeps the ${probe} probe`);
      assert.ok(!published.includes(marker), `the public output omits the ${probe} probe`);
    }
  });
}

test("Rsbuild SSR remote publishes types that a host can type-check against", () => {
  const client = join(rsbuildSsrRemoteDist, "client");
  const manifest = readJson(join(client, "mf-manifest.json"));
  // Hosts find the archive through the browser manifest.
  assert.equal(manifest.metaData.types.zip, "@mf-types.zip");
  assert.equal(manifest.metaData.types.api, "@mf-types.d.ts");

  // The browser build owns the types: the Node container's directory has none.
  assert.equal(
    readdirSync(join(client, "ssr")).some((file) => file.includes("mf-types")),
    false,
    "the server container does not generate its own types",
  );

  // Unpack the archive where a host's consumeTypes would, and compile a host module against
  // it. The archive's declarations import React and TanStack Start, so the check runs from a
  // host package that resolves both.
  const host = join(root, "apps", "rsbuild-ssr-host");
  const check = join(host, "node_modules", ".cache", "federated-types-check");
  rmSync(check, { force: true, recursive: true });
  const types = join(check, "@mf-types", "tanstack_rsbuild_ssr_remote");
  mkdirSync(types, { recursive: true });
  execFileSync("unzip", ["-q", join(client, "@mf-types.zip"), "-d", types]);
  writeFileSync(
    join(check, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        jsx: "react-jsx",
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
        paths: { "tanstack_rsbuild_ssr_remote/*": ["./@mf-types/tanstack_rsbuild_ssr_remote/*"] },
        skipLibCheck: true,
        strict: true,
        target: "ES2022",
        types: [],
      },
      files: ["consumer.tsx"],
    }),
  );
  writeFileSync(
    join(check, "consumer.tsx"),
    `import StatusCard from "tanstack_rsbuild_ssr_remote/StatusCard";
import { getRemoteGreeting } from "tanstack_rsbuild_ssr_remote/serverFunctions";

export const card = <StatusCard />;
// @ts-expect-error StatusCard takes no props.
export const invalid = <StatusCard unknown />;

export async function greeting() {
  const { message } = await getRemoteGreeting();
  // The server function's return type keeps its literal value.
  const exact: "Answered by the Rsbuild remote's server" = message;
  return exact;
}
`,
  );
  const typescript = rootRequire.resolve("typescript/package.json");
  const tsc = join(dirname(typescript), readJson(typescript).bin.tsc);
  try {
    execFileSync(process.execPath, [tsc, "-p", check], {
      cwd: check,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    assert.fail(
      `the host's module does not type-check:\n${error.stdout ?? ""}${error.stderr ?? ""}`,
    );
  } finally {
    rmSync(check, { force: true, recursive: true });
  }
});

test("Vite host records the TanStack remote and server-side loader", () => {
  const manifest = readJson(join(viteHostDist, "client", "mf-manifest.json"));
  const remote = manifest.remotes.find(
    ({ alias, moduleName }) => alias === "tanstack_vite_remote" && moduleName === "StatusCard",
  );
  assert.equal(remote?.moduleName, "StatusCard");

  // The loader may be inlined into another chunk, so look for its plugin name in the code
  // instead of a chunk file name.
  const serverCode = readBundleCode(join(viteHostDist, "server"));
  assert.match(serverCode, /mf-vite:ssr-entry-loader/);
  assert.match(serverCode, /tanstack_vite_remote/);
});

test("Vite and Rsbuild publish reciprocal client interoperability contracts", () => {
  const viteHostManifest = readJson(join(viteHostDist, "client", "mf-manifest.json"));
  const rsbuildHostManifest = readJson(join(rsbuildHostDist, "client", "mf-manifest.json"));
  const rsbuildRemoteClient = readJson(join(rsbuildRemoteDist, "client", "mf-manifest.json"));
  const rsbuildSsrHostManifest = readJson(join(rsbuildSsrHostDist, "client", "mf-manifest.json"));

  assert.equal(
    viteHostManifest.remotes.find(({ alias }) => alias === "tanstack_rsbuild_remote")?.moduleName,
    "StatusCard",
  );
  assert.equal(
    rsbuildHostManifest.remotes.find(({ alias }) => alias === "tanstack_vite_remote")?.entry,
    "http://127.0.0.1:3001/mf-manifest.json",
  );
  assert.equal(
    rsbuildHostManifest.remotes.find(({ alias }) => alias === "tanstack_rsbuild_remote")?.entry,
    "http://127.0.0.1:3002/mf-manifest.json",
  );
  assert.equal(rsbuildRemoteClient.metaData.remoteEntry.type, "global");
  assert.equal(rsbuildRemoteClient.metaData.remoteEntry.name, "remoteEntry.js");
  const statusCard = rsbuildRemoteClient.exposes.find(({ path }) => path === "./StatusCard");
  assert.ok(statusCard?.assets.css.sync.length > 0, "Rsbuild StatusCard CSS is published");
  assert.equal(
    existsSync(join(rsbuildRemoteDist, "server", "serverRemoteEntry.cjs")),
    false,
    "client-only cross-bundler remote does not publish an unused SSR container",
  );
  assert.equal(
    existsSync(join(rsbuildHostDist, "server", "mf-manifest.json")),
    false,
    "client-only cross-bundler host does not initialize remotes during SSR",
  );

  for (const manifest of [rsbuildRemoteClient]) {
    for (const dependency of ["react", "react-dom"]) {
      assert.equal(
        manifest.shared.find(({ name }) => name === dependency)?.singleton,
        true,
        `${dependency} is a singleton`,
      );
    }
  }

  for (const [manifest, host] of [
    [viteHostManifest, "Vite host"],
    [rsbuildHostManifest, "Rsbuild host"],
    [rsbuildSsrHostManifest, "Rsbuild SSR host"],
  ]) {
    for (const dependency of ["@tanstack/react-router", "@tanstack/router-core"]) {
      const shared = manifest.shared.find(({ name }) => name === dependency);
      assert.equal(shared?.singleton, true, `${host} shares ${dependency} as a singleton`);
      assert.ok(shared?.requiredVersion, `${host} pins ${dependency}`);
    }
  }
});
