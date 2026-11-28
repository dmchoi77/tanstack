import { defineConfig } from "@rslib/core";

const entry = {
  index: "./src/index.ts",
  "node-entry-loader": "./src/node-entry-loader.ts",
  "remote-errors": "./src/remote-errors.ts",
  "remote-fetch": "./src/remote-fetch.ts",
  "remote-stylesheet-adapter": "./src/remote-stylesheet-adapter.ts",
  "remote-stylesheet-remotes": "./src/remote-stylesheet-remotes.ts",
  "remote-stylesheet-resolver": "./src/remote-stylesheet-resolver.ts",
  rsbuild: "./src/rsbuild.ts",
  runtime: "./src/runtime.ts",
  "server-container": "./src/server-container.ts",
  "server-container-rpc": "./src/server-container-rpc.ts",
  "server-functions": "./src/server-functions.ts",
  shared: "./src/shared.ts",
  vite: "./src/vite.ts",
  "vite-compat": "./src/vite-compat.ts",
};

const output = {
  distPath: { root: "./dist" },
  sourceMap: { js: "source-map" },
  target: "node",
} as const;

// The `build` script runs the CJS library first. With TypeScript 7, rsbuild-plugin-dts
// renames every `.d.ts` in `dist` to `.d.cts` during the CJS pass, which would also
// consume the ESM declarations if they were emitted first.
export default defineConfig({
  lib: [
    {
      bundle: false,
      dts: { autoExtension: true },
      format: "esm",
      output,
      redirect: { dts: { extension: true } },
      source: { entry },
      syntax: "es2022",
    },
    {
      bundle: false,
      dts: { autoExtension: true },
      format: "cjs",
      output,
      source: { entry },
      syntax: "es2022",
    },
  ],
});
