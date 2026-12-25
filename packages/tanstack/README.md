# @module-federation/tanstack

TanStack Start integration for Module Federation on Vite and Rsbuild. The
adapter packages are optional peers, so importing one adapter does not resolve
the other.

## Support status

| Host    | Remote  | Browser federation | Federated SSR                      |
| ------- | ------- | ------------------ | ---------------------------------- |
| Vite    | Vite    | Supported          | Supported                          |
| Vite    | Rsbuild | Supported          | Supported (remote: `server: true`) |
| Rsbuild | Vite    | Supported          | Supported (host: `server: true`)   |
| Rsbuild | Rsbuild | Supported          | Supported (both: `server: true`)   |

"Federated SSR" means the remote component is rendered into the host's initial
HTML. Every row is covered by browser tests against both development servers
and production builds: the remote hydrates, shares the host's React and
context, responds to clicks, logs no errors, and the host falls back and
recovers when the remote goes offline.

## Vite

```ts
import { tanstackStartModuleFederation } from "@module-federation/tanstack/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    tanstackStartModuleFederation({
      name: "host",
      shareStrategy: "loaded-first",
      remotes: {
        remote: {
          type: "module",
          name: "remote",
          entry: "https://example.test/remoteEntry.js",
        },
      },
    }),
    tanstackStart(),
    react(),
  ],
});
```

Place the federation wrapper before `tanstackStart()`, followed by the React
plugin. The root import (`@module-federation/tanstack`) is the same Vite
adapter.

Defaults:

- `filename: "remoteEntry.js"`, `manifest: true`, and
  `hostInitInjectLocation: "entry"`.
- `react`, `react-dom`, `@tanstack/react-router`, and `@tanstack/router-core`
  are shared singletons. When the config declares `remotes`, they are also
  `eager`, so the host's own React and Router runtimes stay in the share scope
  and a remote built by another bundler cannot replace them. Remote-only builds
  stay lazy.
- Any entry you pass in `shared` replaces the default for that package.

A Vite host renders before lazy shared modules resolve, so mark any other shared
package the host imports from its entry or root route as `eager: true`, as the
wrapper does for React. Remotes can keep their shares lazy.

For a Vite host, configure SSR entry revalidation directly with the Vite
option:

```ts
tanstackStartModuleFederation({
  name: "host",
  ssrEntryLoader: { maxAgeMs: 30_000 },
  // ...remotes and shared options
});
```

Vite's `maxAgeMs` revalidation is version-aware when the remote is resolved
from an `mf-manifest.json`. Convention-resolved or direct server-entry URLs do
not provide a remote version; use a manifest URL or call the Vite loader's
explicit `revalidate()` when those URLs must be refreshed. Only `loadRemote()`
picks up the new version: on a Vite host, `import("remote/Expose")` is an ES
module that Node evaluates once, so it keeps the first version, also in
`lazyRemote`.

The wrapper omits the global Module Federation `target` option. TanStack
Start's client and SSR environments need `@module-federation/vite` to select
`web` and `node` independently.

The Vite adapter requires Vite 8, like TanStack Start's own examples and
`@vitejs/plugin-react` 6. It stops with an error on older versions, where
`@module-federation/vite` cannot load remotes on the server.

A Vite host renders Rsbuild remotes on the server when they are built with
`server: true` (see below). Declare such a remote by its manifest, so the
server can find the Node container:

```ts
remotes: {
  rsbuild_remote: {
    type: "global",
    name: "rsbuild_remote",
    entry: "https://example.test/mf-manifest.json",
  },
},
```

## Rsbuild

```ts
import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/rsbuild";
import { tanstackStartModuleFederation } from "@module-federation/tanstack/rsbuild";

export default defineConfig({
  plugins: [
    pluginReact(),
    tanstackStart(),
    ...tanstackStartModuleFederation({
      federation: {
        name: "remote",
        exposes: { "./StatusCard": "./src/StatusCard.tsx" },
      },
    }),
  ],
});
```

The adapter returns an array of Rsbuild plugins; spread it into `plugins`, after
`tanstackStart()`. It emits script-compatible browser output, so the manifest
can be consumed by Vite and Rsbuild hosts.

Defaults:

- `react`, `react-dom`, `@tanstack/react-router`, and `@tanstack/router-core`
  are shared singletons, `eager` for hosts (configs with `remotes`) and lazy
  for remote-only builds.
- `experiments.asyncStartup: true`, so entries wait for shared modules before
  running. Pass `experiments: { asyncStartup: false }` to opt out.
- A remote's browser build uses `publicPath: "auto"`, so hosts on other origins
  load its chunks from the remote. TanStack Start otherwise derives `/` from
  `server.base`. An absolute asset prefix, such as a CDN URL, is kept.

Hosts on either bundler should set `shareStrategy: "loaded-first"` (a top-level
option of the Vite wrapper, `federation.shareStrategy` here), so a remote loads
when the host first uses it. With Module Federation's default `version-first`
strategy, a host loads every remote's manifest and entry when it starts, and a
single offline remote breaks it: an Rsbuild host leaves every remote loading,
an Rsbuild host with `server: true` answers every request with a 500, and a
Vite host renders the other remotes but logs a federation error for each shared
package.

### SSR federation

Pass `server: true` (or an options object) to federate on the server:

- **Remotes** (`exposes`) build a Node container, `remoteEntry.ssr.cjs`, next to
  `remoteEntry.js` in `dist/client` (its chunks go in `dist/client/ssr/`), and
  advertise it in `mf-manifest.json` as `ssrRemoteEntry`. Deploy `dist/client`
  as usual; the container is public and holds the exposed modules and what
  they import (see below for what stays out). The remote's own server output
  is unchanged. Vite and Rsbuild hosts can both render it.
- **Hosts** (`remotes`) load remotes on the server through the Module
  Federation Node runtime. TanStack Start's server output becomes async-node
  CommonJS (`dist/server/index.cjs`), with `dist/server/index.js` re-exporting
  it, so `rsbuild preview` and deployments that import `index.js` keep working.
  The dev server writes its server bundle to
  `node_modules/.cache/tanstack-start-federation/` instead, so a production
  build in `dist/server` survives development sessions. Rsbuild remotes need
  `server: true` too. Vite remotes need nothing extra on
  their side, but the host must have `@module-federation/vite` (and its `vite`
  peer) installed: their server entries are ES modules, loaded by that
  package's SSR loader.

The container is public, so it must not contain server function handlers.
TanStack Start compiles only its own environments, and the adapter compiles the
container the way Start compiles a server environment that calls functions
provided elsewhere: each `createServerFn` handler becomes an RPC caller, and
the handler stays in the remote's own server output. The build fails if a
module in the container still defines a server function after that, for
example with a TanStack Start release whose compiler the adapter cannot load.
A Vite remote's published SSR entry, `remoteEntry.ssr.js`, gets the same
treatment: the adapter has `@module-federation/vite` build it in its own
`mf_server` environment (`dist/mf_server`, copied next to the browser assets),
compiled as a caller. The remote's server keeps answering those calls; see
[Remote server functions](#remote-server-functions).

The build also fails when a `*.server.*` file, or a module that imports
`@tanstack/<framework>-start/server` or `/server-only`, reaches the container
(Rsbuild development builds warn instead); TanStack Start keeps those out of
the browser build only. Imports that only `createServerFn` handlers use are
fine. Before Start's server compile, the adapter compiles the container's
modules (except TanStack's own packages) with Start's browser compiler, which
removes the rest of their server-side code: `createServerOnlyFn` functions
throw, `createIsomorphicFn` functions run their `.client()` implementation, and
`createMiddleware` loses `.server()` and `.validator()`, which run on the
remote's server. This applies while a host renders the remote on its server
too, so exposed code that needs server behavior there must call a server
function.

When a remote's server entry cannot load, the host's runtime plugin throws a
`RemoteEntryError` whose `phase` is `fetch`, `evaluate`, or `loader` and whose
`cause` is the original error.

The Rsbuild Node entry loader accepts an optional `onError` callback for
structured observability:

```ts
tanstackStartModuleFederation({
  federation: {
    // ...
  },
  server: {
    ssrEntryLoader: {
      onError: ({ code, phase, remote, retryable, status, url }) => {
        reportRemoteFailure({ code, phase, remote, retryable, status, url });
      },
    },
  },
});
```

The callback is invoked once for the final `RemoteEntryError`. Its `code`,
`phase`, `retryable`, URL and HTTP metadata can be used for metrics or retry
decisions. Callback errors are ignored, there is no default console logging,
and request bodies, cookies and authorization headers are not included in the
event. HTTP failures may include the bounded, normalized `bodyPreview`.

Server entries are cached for the lifetime of the Node process by default. To
pick up a rebuilt remote while keeping the process running, configure the
revalidation window on an Rsbuild host:

```ts
tanstackStartModuleFederation({
  federation: {
    name: "host",
    remotes: {
      remote: "remote@https://example.test/mf-manifest.json",
    },
  },
  server: {
    ssrEntryLoader: {
      maxAgeMs: 30_000,
    },
  },
});
```

For an Rsbuild host, when `maxAgeMs` expires, the adapter invalidates the
Module Federation remote container cache, and for a Vite remote the Vite SSR
entry-loader cache, only when the remote's manifest or server entry changed.
While they cannot be fetched, the loaded version stays and `onError` receives
the fetch failure at each expiry. This applies to this
adapter's Rsbuild remotes and to Vite remotes declared by `mf-manifest.json` or
a `.ssr.js` entry. Other remotes, Vite development entries, and remotes that
load remotes of their own are invalidated at every expiry. Every loaded version
of a Vite remote stays in memory until the host restarts. The option is also
forwarded to the Vite SSR entry loader. `strategy` and
`fetchMaxBytes` apply to Vite SSR entries, while `fetchTimeoutMs` applies to
both Vite and CommonJS server-entry requests. Set either limit to `0` to
disable it. Concurrent requests for an expired remote share one revalidation
request on this adapter path.

On the server, `loadRemote()`, `import("remote/Expose")`, and `lazyRemote`'s
`preload()` pick up the new version; a static `import` keeps the first one, so
import exposes that share state, such as a context and its consumers, the same
way. When a refresh fails, `import()` logs the error and keeps its loaded
version for another `maxAgeMs`.

Revalidation makes subsequent loads use the new remote entry and exposed
modules, but does not safely replace already loaded process-level shared
singletons such as React. Restart the host process after changing a shared
singleton's version or implementation. For Rsbuild/CommonJS remotes,
invalidation also re-evaluates the downloaded server entry with a forced
container re-registration. Module-scope side effects in a remote (for example
timers or process listeners) are not automatically disposed, so use
revalidation only for remotes whose evaluation is safe to repeat.

## Rendering remotes on the server

Hosts on either bundler render remotes the same way: wrap the remote in
`lazyRemote`, preload it in the route `loader`, render it inside a Suspense and
error boundary, and link its stylesheets from the route's `head`:

```tsx
import { getRemoteStylesheets, lazyRemote } from "@module-federation/tanstack/runtime";
import { createFileRoute } from "@tanstack/react-router";

const StatusCard = lazyRemote(() => import("remote/StatusCard"));

export const Route = createFileRoute("/")({
  // Preloading the remote before rendering streams its markup inline in the server
  // response. Catch route-loader failures so an unavailable remote does not fail the route.
  loader: async () => {
    const [stylesheets] = await Promise.all([
      getRemoteStylesheets("remote/StatusCard", {
        onError: (error) => console.error("Remote stylesheet lookup failed", error),
      }).catch(() => []),
      StatusCard.preload().catch(() => null),
    ]);
    return { stylesheets };
  },
  head: ({ loaderData }) => ({
    links: loaderData?.stylesheets.map((href) => ({ href, rel: "stylesheet" })),
  }),
  component: () => (
    <RemoteBoundary fallback="Loading…">
      <StatusCard />
    </RemoteBoundary>
  ),
});
```

`RemoteBoundary` stands for any error boundary around a `Suspense`; the
examples in `apps/` include one. The route loader must catch remote failures.
During SSR, React does not guarantee that an error boundary switches to its
fallback for a rejected lazy module; the fallback is handled during client
rendering or hydration recovery instead.

- **`lazyRemote(load, { retryAfterMs })`** is `React.lazy` for remotes. A
  `React.lazy` component that fails once stays rejected until its lazy instance
  is recreated. `lazyRemote` recreates it on the first render or `preload()`
  after `retryAfterMs` (5 seconds by default), so a later request can retry a
  remote that recovered.
- **`Component.preload()`**, on every `lazyRemote` component, loads the remote
  now and resolves with its module; await it in the route loader. A component
  that has not loaded yet suspends on its first render, even when the module is
  already cached, and a streaming server then sends its markup in a hidden
  segment that only JavaScript reveals: the first request after a server
  starts, and the first after a remote recovers. Once `preload()` resolves, the
  component renders the module directly. `preload()` shares load attempts,
  failures, and `retryAfterMs` with rendering, so a loader and a render never
  load a remote twice. This retry policy does not make an SSR error boundary render
  its fallback. The import itself loads again after a failure too: `@module-federation/vite`
  1.23.3+ retries failed server loads, and the Rsbuild adapter removes a failed
  remote module from Rspack's module cache.
- **`getRemoteStylesheets("remote/Expose", options)`** resolves a configured Vite or
  Rsbuild remote through the adapter and lists the stylesheets its manifest declares,
  as absolute URLs. A remote's CSS otherwise loads with its JavaScript, after the HTML,
  so the server-rendered markup would be unstyled until then. It works in the browser
  and on the server, reuses a fetched manifest for 30 seconds (`maxAgeMs`), reports
  failures through `onError`, and still rejects when the manifest is unreachable or does
  not list the expose. The explicit `getRemoteStylesheets(manifestUrl, expose, options)`
  form remains available when the manifest boundary is known by the caller.

  The adapter resolver matches a remote by its configured key, `name`, or `alias`, and
  reads the manifest from the remote's entry: an entry that is already a `.json` manifest
  is used as is, and any other entry, such as `remoteEntry.js`, maps to `mf-manifest.json`
  in the same directory. A remote configured with several entries uses the first one. For
  a different layout, build a resolver with
  `createRemoteStylesheetResolver(remotes, { resolveManifestUrl })` and pass it as the
  `resolveRemote` option. Without an adapter, such as in a unit test, the `remote/Expose`
  form rejects with `RemoteStylesheetResolutionError` unless `resolveRemote` is passed.

  When an Rsbuild host gives its server other remote URLs (`server.remotes`), the server
  fetches the manifest from its own remote but links stylesheets from the client remote
  the specifier names, since the browser loads them. Without such a client remote, or
  without an absolute http(s) URL for it (a `promise`, templated, or relative entry),
  links come from the server's remote as before. Both remotes must serve the same build.
  A custom resolver can do the same with
  `createRemoteStylesheetResolver(serverRemotes, { publicRemotes: clientRemotes })`, or by
  returning `publicManifestUrl` next to `manifestUrl`.

- **`dedupeRemoteStylesheets(...groups)`** removes duplicate stylesheet URLs while
  preserving their first declaration order.

Remote manifest fetches throw `RemoteFetchError` from the `runtime` entry. Its
`code` distinguishes network, timeout, HTTP, response-size, and JSON parse
failures. HTTP failures preserve `status`, `statusText`, and a normalized
`bodyPreview` of at most 240 characters; `retryable` is true for network,
timeout, and transient HTTP failures.

A timeout used to reject with the raw `AbortError`. It now rejects with a
`RemoteFetchError` whose `code` is `TANSTACK-REMOTE-FETCH-TIMEOUT`, and the
`AbortError` is its `cause`. `RemoteEntryError.cause` is that `RemoteFetchError`
too when a server entry cannot be fetched, so check `code` instead of
`name === "AbortError"`.

## Deferring remote hydration

TanStack Start's `<Hydrate>` works around remote components. The server renders
the remote into the HTML as before; the browser keeps that markup and loads the
remote's code only when the `when` trigger fires, such as `visible()` for a
remote below the fold:

```tsx
import { lazyRemote } from "@module-federation/tanstack/runtime";
import { createFileRoute } from "@tanstack/react-router";
import { Hydrate } from "@tanstack/react-start";
import { visible } from "@tanstack/react-start/hydration";

const Reviews = lazyRemote(() => import("remote/Reviews"));

export const Route = createFileRoute("/product")({
  // Link the remote's stylesheets from `head` as in the previous section.
  loader: () => (typeof window === "undefined" ? Reviews.preload().catch(() => null) : null),
  component: () => (
    <Hydrate when={visible()}>
      <RemoteBoundary fallback="Loading…">
        <Reviews />
      </RemoteBoundary>
    </Hydrate>
  ),
});
```

- **Share strategy.** The host must use `shareStrategy: "loaded-first"`. With
  `version-first`, it loads every remote's manifest and entry at startup, and
  only the exposed module's own chunks wait for the trigger.
- **Loader.** The browser does not run the loader on the first page load, but
  it does after a client-side navigation, where an unconditional `preload()`
  loads the remote before the boundary is visible. Preloading only on the
  server, as above, keeps the remote inline in the server response and leaves
  the browser to load it when the boundary hydrates.
- **Stylesheets.** Keep linking the remote's stylesheets from `head`: the
  server-rendered markup needs them before any JavaScript runs.
- **Prefetching.** A strategy passed as `prefetch`, such as
  `visible({ rootMargin: "1200px" })`, loads only the host's code-split chunk
  for the boundary, not the remote. To load the remote ahead of hydration, pass
  a function that calls `preload()`:
  `prefetch={async ({ waitFor }) => { await waitFor(idle()); await Reviews.preload().catch(() => null); }}`.
  Hydration waits for the function, and a rejection reaches the nearest error
  boundary. `idle()`, `interaction()`, `media()`, and `condition()` call it;
  `visible()` ignores a function.
- **Inside a remote.** An exposed module can use `<Hydrate>` too. The adapter
  compiles the remote's server container with TanStack Start's transform, like
  its browser build, so the server and the browser agree on each boundary, and
  the boundary's chunk loads from the remote's origin.

## Remote server functions

A remote's exposed modules can call the remote's `createServerFn`
functions, and the calls run on the remote's server, wherever a host renders
them. The remote's code calls its server function base on the page's origin,
which is the host's, so the remote gives its server functions a base the host
can recognize, and the host forwards those calls:

```ts
// The remote's vite.config.ts or rsbuild.config.ts. The base is /_federation/<federation name>/_serverFn.
tanstackStart({ serverFns: { base: "/_federation/catalog/_serverFn" } });
```

```ts
// The host's src/start.ts
import { createRemoteServerFunctions } from "@module-federation/tanstack/server-functions";
import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";

const remoteServerFunctions = createRemoteServerFunctions({
  remotes: { catalog: { origin: () => process.env.CATALOG_ORIGIN! } },
});

export const startInstance = createStart(() => ({
  requestMiddleware: [
    // Request middleware replaces Start's default check for the host's own server functions.
    createCsrfMiddleware({ filter: ({ handlerType }) => handlerType === "serverFn" }),
    createMiddleware().server(
      ({ next, request }) => remoteServerFunctions.handle(request) ?? next(),
    ),
  ],
}));
```

- **In the browser**, `handle` forwards calls under
  `/_federation/<name>/_serverFn/` to the remote's `origin`. It accepts only
  calls from the host's own pages, forwards only the headers TanStack Start's
  protocol uses, and drops `Set-Cookie` from the answer. Middleware placed
  before it, such as authentication, runs first. A reverse proxy that routes
  the same path to the remote's server works as well.
- **While the host renders**, the remote's Node container calls the remote's
  `origin` over HTTP with TanStack Start's serialization. `createRemoteServerFunctions`
  must have run on the host's server by then, which `src/start.ts` ensures.
- The remote's server checks that calls come from its own origin, so both
  paths send it `Sec-Fetch-Site: same-origin` and the remote's origin as `Origin`.
  TanStack Start checks `Sec-Fetch-Site` first, so an `origin` allowlist in the remote's
  `createCsrfMiddleware` options does not apply to calls from the host; its
  `secFetchSite` option must accept `same-origin`, as the default does.
- Cookies and authorization headers reach the remote only when the remote's
  `headers` option returns them. It receives the request the host is handling,
  in the browser path and while rendering, so it can send exactly what the
  remote needs: `headers: ({ request }) => ({ "x-user": userFrom(request) })`.
  The host's cookies belong to the host's origin; forward the whole `cookie`
  header only when the remote should see all of them. The `/visitor` page of
  the SSR examples shows the pattern. A remote that trusts such a header must
  only accept it from the host, for example on a private network.
- `timeoutMs` (10 seconds by default) bounds the wait for the remote's response
  headers, not a streamed body. An unreachable or slow remote answers `502` in
  the browser and rejects during server rendering.
- `createRemoteServerFunctions` accepts an optional `onError` callback. It
  receives `TANSTACK-SERVER-FUNCTION-NETWORK`,
  `TANSTACK-SERVER-FUNCTION-TIMEOUT`, or
  `TANSTACK-SERVER-FUNCTION-CONFIG` events. Browser forwarding still returns
  the existing `502` response, while server-rendering calls still reject.
  Callback errors are ignored, and request/response bodies and headers are
  excluded from the event. Caller-request aborts are propagated without being
  reported.

The build fails when a remote's exposed modules call server functions and its
`serverFns.base` is not `/_federation/<name>/_serverFn`.

## Federated types

Module Federation's `dts` option works with the Rsbuild adapter. A remote's
browser build generates its types, `@mf-types.zip` and `@mf-types.d.ts`, next
to `mf-manifest.json`, which advertises them. The remote's Node container never
generates its own. The archive declares the exposed modules as compiled from
source, so a server function keeps its return type, literal values included:

```ts
// The remote's rsbuild.config.ts
tanstackStartModuleFederation({
  federation: {
    name: "catalog",
    exposes: { "./serverFunctions": "./src/server-functions.ts" },
    dts: { generateTypes: { abortOnError: true }, consumeTypes: false },
  },
  server: true,
});
```

A host consumes them with `dts.consumeTypes`, which downloads each archive
through the remote's manifest into `@mf-types/<remote>/`, so the remotes must
be reachable when the host builds or starts its development server. Point the
host's `tsconfig.json` at the downloaded types:

```json
{ "compilerOptions": { "paths": { "catalog/*": ["./@mf-types/catalog/*"] } } }
```

The generated declarations import the remote's own dependencies, such as
`@tanstack/react-start`, so the host must resolve the same packages. The host
also needs `skipLibCheck`: Module Federation's generator keeps stylesheet
imports in the declarations and re-exports a `default` from every exposed
module, including modules without one.

In a monorepo that builds hosts and remotes in parallel, build the remotes and
serve their output before the host build, or keep handwritten declarations for
the remote modules, as the examples here do.

## Known limitations

- Remote server functions use the host's serialization adapters while the host
  renders, so values that need the remote's own adapters do not cross. Remotes
  that use a router `basepath` are not supported.
- In development, a Vite remote's server modules import React from the files
  its dev server resolves, so host and remote must resolve React to the same
  files, as they do in a monorepo. Production builds take React from the
  host's share scope.
- A Vite dev server injects CSS from JavaScript, so its manifest lists no
  stylesheets and `getRemoteStylesheets` returns none for it in development.
- In development, an Rsbuild host cannot render a Vite remote on the server
  when the remote's exposed modules import `@tanstack/react-start`, for example
  for `<Hydrate>`: the host resolves `@tanstack/router-core` subpaths to the
  package's main entry. Production builds are not affected.

## Requirements

- Node 22.18+, 24.11+, or 26+.
- TanStack Start 1.167.43+ (the first release with the Rsbuild integration).
- React 19, which the tests use. TanStack Start also accepts React 18, but as
  of 1.168 its Rsbuild server build fails with it: TanStack Router imports
  React's `use`, which React 18 lacks. React 18 with Vite builds but is
  untested.
- Vite: `@module-federation/vite` 1.24.1+ and `vite` 8.
- Rsbuild: `@module-federation/rsbuild-plugin` and `@rsbuild/core`. An Rsbuild
  host that renders Vite remotes on the server also needs
  `@module-federation/vite` 1.24.1+ and `vite`.
