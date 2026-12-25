import Module, { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRequire = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages", "tanstack", "package.json"),
);

/** The bundler runtime that carries out an Rsbuild host's `import("remote/…")`. */
export const bundlerRuntimeDist = dirname(
  createRequire(packageRequire.resolve("@module-federation/rsbuild-plugin")).resolve(
    "@module-federation/webpack-bundler-runtime",
  ),
);

/**
 * Runs the bundler runtime's `remotes.cjs` the way a server bundle does: load the chunk, then
 * require. Returns the bundle's `import("<remote>/Card")`.
 */
export function bundledImport(path, code, instance, remote = "remote") {
  const runtime = new Module(path);
  runtime.filename = path;
  runtime.paths = Module._nodeModulePaths(dirname(path));
  runtime._compile(code, path);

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
    idToRemoteMap: { card: [{ externalType: "script", name: remote }] },
    webpackRequire,
  };
  return async () => {
    const promises = [];
    runtime.exports.remotes({ ...options, promises });
    await Promise.all(promises);
    return webpackRequire("card");
  };
}
