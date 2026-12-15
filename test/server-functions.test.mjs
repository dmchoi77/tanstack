import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages", "tanstack", "dist");
const {
  createRemoteServerFunctions,
  fetchRemoteServerFunction,
  RemoteServerFunctionError,
  remoteServerFunctionBase,
} = await import(pathToFileURL(join(dist, "server-functions.js")).href);

// Start's own CSRF check, which Start runs on every server function call by default, from the
// public entry of the TanStack Start the package builds against. Start's entry is ESM only, so
// `require.resolve` cannot find it. The test that needs it loads it, so a change in Start's
// packaging fails that test alone.
async function loadStartCsrfCheck() {
  const manifest = createRequire(join(root, "packages", "tanstack", "package.json")).resolve(
    "@tanstack/react-start/package.json",
  );
  let entry = JSON.parse(readFileSync(manifest, "utf8")).exports?.["."];
  // Follow the export conditions Node uses for `import`.
  while (entry && typeof entry === "object") entry = entry.import ?? entry.node ?? entry.default;
  assert.equal(typeof entry, "string", "TanStack Start's package entry");
  const { isCsrfRequestAllowed } = await import(pathToFileURL(join(dirname(manifest), entry)).href);
  assert.equal(typeof isCsrfRequestAllowed, "function", "TanStack Start's isCsrfRequestAllowed");
  return isCsrfRequestAllowed;
}

const host = "http://host.test";
const base = remoteServerFunctionBase("catalog");

// A remote server that records what it receives and answers according to the path.
let remote;
let remoteOrigin;
let received = [];

before(async () => {
  remote = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({ body, headers: request.headers, method: request.method, url: request.url });

    if (request.url.includes("/slow-headers")) {
      setTimeout(() => response.end("late"), 500);
      return;
    }
    if (request.url.includes("/slow-body")) {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("first ");
      setTimeout(() => response.end("second"), 300);
      return;
    }
    response.writeHead(201, {
      "content-type": "application/json",
      "set-cookie": "remote=1",
      "x-tss-serialized": "true",
    });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => remote.listen(0, "127.0.0.1", resolve));
  remoteOrigin = `http://127.0.0.1:${remote.address().port}`;
});

after(() => remote.close());

function call(path, init = {}) {
  return new Request(new URL(path, host), {
    ...init,
    headers: { "sec-fetch-site": "same-origin", ...init.headers },
  });
}

test("the base for a remote's server functions is namespaced by its name", () => {
  assert.equal(base, "/_federation/catalog/_serverFn/");
});

test("leaves other requests to the host", () => {
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin } },
  });
  assert.equal(handle(call("/")), undefined);
  assert.equal(handle(call("/_serverFn/abc")), undefined);
  assert.equal(handle(call("/_federation/other/_serverFn/abc")), undefined);
  assert.equal(handle(call("/_federation/catalog/elsewhere/abc")), undefined);
});

test("forwards a same-origin call with Start's protocol headers only", async () => {
  received = [];
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin } },
  });
  const response = await handle(
    call(`${base}fn-1?payload=1`, {
      body: '{"data":1}',
      headers: {
        accept: "application/json",
        authorization: "Bearer host-token",
        "content-type": "application/json",
        cookie: "session=host",
        "x-tsr-serverfn": "true",
        "x-unrelated": "1",
      },
      method: "POST",
    }),
  );

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get("x-tss-serialized"), "true");
  assert.equal(response.headers.get("set-cookie"), null, "remote cookies stay off the host");

  const [{ body, headers, method, url }] = received;
  assert.equal(method, "POST");
  assert.equal(url, `${base}fn-1?payload=1`);
  assert.equal(body, '{"data":1}');
  assert.equal(headers.origin, remoteOrigin, "presents the remote's origin");
  assert.equal(headers["x-tsr-serverfn"], "true");
  assert.equal(headers["content-type"], "application/json");
  for (const header of ["authorization", "cookie", "x-unrelated"]) {
    assert.equal(headers[header], undefined, `${header} is not forwarded`);
  }
});

test("adds the headers the host chooses, with the request it is handling", async () => {
  received = [];
  const { handle } = createRemoteServerFunctions({
    remotes: {
      catalog: {
        headers: ({ request }) => ({
          cookie: request.headers.get("cookie"),
          origin: "evil",
          "sec-fetch-site": "cross-site",
        }),
        origin: remoteOrigin,
      },
    },
  });
  await handle(call(`${base}fn-2`, { headers: { cookie: "session=host" } }));
  assert.equal(received[0].headers.cookie, "session=host");
  assert.equal(received[0].headers.origin, remoteOrigin, "headers cannot replace the origin");
  assert.equal(
    received[0].headers["sec-fetch-site"],
    "same-origin",
    "headers cannot replace Sec-Fetch-Site",
  );
});

test("rejects calls that do not come from the host's own pages", async () => {
  received = [];
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin } },
  });
  for (const headers of [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": null, origin: "http://evil.test" },
    { "sec-fetch-site": null, referer: "http://evil.test/page" },
    { "sec-fetch-site": null },
  ]) {
    const request = new Request(new URL(`${base}fn-3`, host), { method: "POST" });
    for (const [key, value] of Object.entries(headers)) {
      if (value !== null) request.headers.set(key, value);
    }
    assert.equal((await handle(request)).status, 403, JSON.stringify(headers));
  }

  const sameOrigin = new Request(new URL(`${base}fn-3`, host), {
    headers: { origin: host },
    method: "POST",
  });
  assert.equal((await handle(sameOrigin)).status, 201, "Origin of the host is accepted");
  assert.equal(received.length, 1, "rejected calls never reach the remote");
});

test("rejects other methods and malformed function paths", async () => {
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin } },
  });
  const put = await handle(call(`${base}fn-4`, { body: "x", method: "PUT" }));
  assert.equal(put.status, 405);
  assert.equal(put.headers.get("allow"), "GET, POST");
  for (const path of [base, `${base}fn/extra`, `${base}fn%2Fextra`]) {
    assert.equal((await handle(call(path))).status, 404, path);
  }
});

test("answers 502 when the remote is unreachable or slow to respond", async () => {
  const events = [];
  const offline = createRemoteServerFunctions({
    remotes: { catalog: { origin: "http://127.0.0.1:9" } },
    onError(event) {
      events.push(event);
      throw new Error("reporter failed");
    },
  });
  const offlineResponse = await offline.handle(call(`${base}fn-5`));
  assert.equal(offlineResponse.status, 502);
  assert.equal(await offlineResponse.text(), 'Remote "catalog" is unavailable');
  assert.deepEqual(
    {
      code: events[0].code,
      remote: events[0].remote,
      retryable: events[0].retryable,
    },
    { code: "TANSTACK-SERVER-FUNCTION-NETWORK", remote: "catalog", retryable: true },
  );

  const timeoutEvents = [];
  const slow = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin, timeoutMs: 100 } },
    onError: (event) => timeoutEvents.push(event),
  });
  const started = Date.now();
  assert.equal((await slow.handle(call(`${base}slow-headers`))).status, 502);
  assert.ok(Date.now() - started < 450, "gives up after the timeout");
  assert.equal(timeoutEvents[0].code, "TANSTACK-SERVER-FUNCTION-TIMEOUT");
});

test("the timeout does not cut off a response that is still streaming", async () => {
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: remoteOrigin, timeoutMs: 100 } },
  });
  const response = await handle(call(`${base}slow-body`));
  assert.equal(await response.text(), "first second");
});

test("resolves a function origin on every call and rejects non-HTTP origins", async () => {
  let origin = remoteOrigin;
  const { handle } = createRemoteServerFunctions({
    remotes: { catalog: { origin: () => origin } },
  });
  assert.equal((await handle(call(`${base}fn-6`))).status, 201);
  origin = "http://127.0.0.1:9";
  assert.equal((await handle(call(`${base}fn-6`))).status, 502);

  const events = [];
  assert.throws(
    () =>
      createRemoteServerFunctions({
        onError: (event) => events.push(event),
        remotes: { catalog: { origin: "file:///etc" } },
      }),
    (error) =>
      error instanceof RemoteServerFunctionError &&
      /needs an http or https origin/.test(error.message),
  );
  assert.equal(events[0].code, "TANSTACK-SERVER-FUNCTION-CONFIG");
  const dynamicEvents = [];
  const dynamic = createRemoteServerFunctions({
    onError: (event) => dynamicEvents.push(event),
    remotes: {
      catalog: {
        origin: () => {
          throw new Error("missing config");
        },
      },
    },
  });
  assert.equal((await dynamic.handle(call(`${base}fn-6`))).status, 502);
  assert.equal(dynamicEvents[0].code, "TANSTACK-SERVER-FUNCTION-CONFIG");
  assert.equal(dynamicEvents[0].retryable, false);

  const headerEvents = [];
  const invalidHeaders = createRemoteServerFunctions({
    onError: (event) => headerEvents.push(event),
    remotes: {
      catalog: {
        headers: () => ({ "\n": "invalid" }),
        origin: remoteOrigin,
      },
    },
  });
  assert.equal((await invalidHeaders.handle(call(`${base}fn-invalid-headers`))).status, 502);
  assert.equal(headerEvents[0].code, "TANSTACK-SERVER-FUNCTION-CONFIG");
  assert.equal(headerEvents[0].retryable, false);

  assert.throws(
    () => createRemoteServerFunctions({ remotes: { "../x": { origin: remoteOrigin } } }),
    /Invalid remote name/,
  );
});

test("does not report or convert caller aborts", async () => {
  const events = [];
  const { handle } = createRemoteServerFunctions({
    onError: (event) => events.push(event),
    remotes: { catalog: { origin: remoteOrigin } },
  });
  const controller = new AbortController();
  const pending = handle(call(`${base}slow-headers`, { signal: controller.signal }));
  controller.abort();
  await assert.rejects(pending, (error) => error?.name === "AbortError");
  assert.equal(events.length, 0);
});

test("reports server-rendering failures with a structured error", async () => {
  const events = [];
  createRemoteServerFunctions({
    onError: (event) => events.push(event),
    remotes: { catalog: { origin: remoteOrigin } },
  });
  await assert.rejects(
    fetchRemoteServerFunction("catalog", `${base}fn-remote`, {}, async () => {
      throw new Error("remote offline");
    }),
    (error) =>
      error instanceof RemoteServerFunctionError &&
      error.code === "TANSTACK-SERVER-FUNCTION-NETWORK" &&
      error.remote === "catalog",
  );
  assert.deepEqual(
    {
      code: events[0].code,
      remote: events[0].remote,
      retryable: events[0].retryable,
      url: events[0].url,
    },
    {
      code: "TANSTACK-SERVER-FUNCTION-NETWORK",
      remote: "catalog",
      retryable: true,
      url: `${remoteOrigin}${base}fn-remote`,
    },
  );
});

test("calls from a remote's container use the host's configuration", async () => {
  await assert.rejects(
    fetchRemoteServerFunction("unrouted", `${remoteServerFunctionBase("unrouted")}fn`, {}),
    /does not route that remote's server functions/,
  );

  received = [];
  createRemoteServerFunctions({ remotes: { catalog: { origin: remoteOrigin } } });
  const response = await fetchRemoteServerFunction("catalog", `${base}fn-7?payload=2`, {
    headers: { "x-tsr-serverfn": "true" },
    method: "GET",
  });
  assert.equal(response.status, 201);
  assert.equal(received[0].url, `${base}fn-7?payload=2`);
  assert.equal(received[0].headers.origin, remoteOrigin);
});

test("calls pass Start's CSRF check on a remote behind a TLS-terminating proxy", async (t) => {
  // The host reaches the remote at its public https origin, but a proxy in front of the remote
  // terminates TLS, so the remote's server builds http URLs, as srvx does without
  // `trustProxy`. Start's CSRF check then rejects a call that presents only the remote's
  // origin.
  const isCsrfRequestAllowed = await loadStartCsrfCheck();
  const seen = [];
  const server = createServer((request, response) => {
    request.resume();
    seen.push(request.headers["sec-fetch-site"]);
    const url = `http://${request.headers.host}${request.url}`;
    isCsrfRequestAllowed({}, { request: new Request(url, { headers: request.headers }) }).then(
      (allowed) => response.writeHead(allowed ? 200 : 403).end(),
      () => response.writeHead(500).end(),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `https://127.0.0.1:${server.address().port}`;
  const networkFetch = globalThis.fetch;
  const throughProxy = (input, init) => {
    const url = new URL(input);
    url.protocol = "http:";
    return networkFetch(url, init);
  };
  const path = `${base}fn-behind-proxy`;
  try {
    const originOnly = await throughProxy(new URL(path, origin), { headers: { origin } });
    assert.equal(originOnly.status, 403, "the remote rejects a call that presents only its origin");

    const { handle } = createRemoteServerFunctions({ remotes: { catalog: { origin } } });
    // `handle` calls the remote with the global fetch.
    t.mock.method(globalThis, "fetch", throughProxy);
    const forwarded = await handle(call(path, { body: "{}", method: "POST" }));
    t.mock.restoreAll();
    const rendered = await fetchRemoteServerFunction(
      "catalog",
      path,
      { body: "{}", method: "POST" },
      throughProxy,
    );
    assert.deepEqual(
      // The browser's call through the host, and the call while the host renders.
      { forwarded: forwarded.status, rendered: rendered.status },
      { forwarded: 200, rendered: 200 },
    );
    assert.deepEqual(
      seen,
      [undefined, "same-origin", "same-origin"],
      "Node's fetch sends Sec-Fetch-Site",
    );
  } finally {
    server.close();
  }
});

test("remotes whose server functions share an ID each reach their own server", async () => {
  // Production builds can give two remotes' functions the same ID, such as one exported
  // from src/server-functions.ts in both. The remote's name keeps their calls apart.
  const servers = await Promise.all(
    ["catalog", "cart"].map(async (name) => {
      const server = createServer((request, response) => {
        // Answer out of order, so a response that reached the wrong caller would show.
        setTimeout(() => response.end(`${name}:${request.url}`), name === "catalog" ? 50 : 0);
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return [name, server, `http://127.0.0.1:${server.address().port}`];
    }),
  );
  try {
    const { handle } = createRemoteServerFunctions({
      remotes: Object.fromEntries(servers.map(([name, , origin]) => [name, { origin }])),
    });
    const id = "shared-function-id";
    const calls = servers.flatMap(([name]) => {
      const path = `${remoteServerFunctionBase(name)}${id}`;
      return [
        // From the browser, through the host.
        handle(call(path, { method: "POST", body: "{}" })).then((response) => response.text()),
        // From the remote's container while the host renders.
        fetchRemoteServerFunction(name, path, { method: "POST", body: "{}" }).then((response) =>
          response.text(),
        ),
      ].map((answer) => answer.then((text) => [name, text]));
    });
    for (const [name, text] of await Promise.all(calls)) {
      assert.equal(text, `${name}:${remoteServerFunctionBase(name)}${id}`);
    }
  } finally {
    for (const [, server] of servers) server.close();
  }
});
