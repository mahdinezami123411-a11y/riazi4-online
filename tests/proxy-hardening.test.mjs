import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createProxyServer } = require("../proxy/index.js");
const ORIGIN = "https://mahdinezami123411-a11y.github.io";
const LOCALHOST = "127.0.0.1";
const servers = [];
let upstream;
let proxy;
let upstreamPort;
let proxyPort;
let upstreamHits = 0;
let upstreamDelayMs = 0;
let onUpstreamArrival;
let onUpstreamResponseAbort;

async function listen(server) {
  server.listen(0, LOCALHOST);
  await once(server, "listening");
  servers.push(server);
  return server.address().port;
}

before(async () => {
  upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    if (onUpstreamArrival) {
      const notify = onUpstreamArrival;
      onUpstreamArrival = undefined;
      notify();
    }
    if (upstreamDelayMs) {
      res.once("close", () => {
        if (!res.writableEnded && onUpstreamResponseAbort) {
          const notify = onUpstreamResponseAbort;
          onUpstreamResponseAbort = undefined;
          notify();
        }
      });
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, upstreamDelayMs);
      return;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  upstreamPort = await listen(upstream);
  proxy = createProxyServer({
    upstreamOrigin: `http://${LOCALHOST}:${upstreamPort}`,
    allowedOrigins: new Set([ORIGIN]),
    maxBodyBytes: 8,
    maxStorageUploadBytes: 16,
    requestBodyTimeoutMs: 500,
    upstreamTimeoutMs: 80
  });
  proxyPort = await listen(proxy);
});

after(async () => {
  for (const server of servers.reverse()) {
    if (server.listening) {
      server.closeAllConnections?.();
      server.close();
    }
  }
});

function url(path = "/") {
  return `http://${LOCALHOST}:${proxyPort}${path}`;
}

function fetchOptions(method = "GET", extra = {}) {
  const { headers = {}, ...rest } = extra;
  return {
    method,
    ...rest,
    headers: { origin: ORIGIN, ...headers }
  };
}

test("keeps the existing health response available without an Origin", async () => {
  const response = await fetch(url("/health"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "fourami-api-proxy",
    health: "/health"
  });
});

test("rejects methods outside the allowlist without contacting the upstream", async () => {
  const beforeHits = upstreamHits;
  const response = await new Promise((resolve, reject) => {
    const req = http.request(url("/rest/v1/example"), {
      method: "TRACE",
      headers: { origin: ORIGIN }
    }, resolve);
    req.on("error", reject);
    req.end();
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, 405);
  assert.match(response.headers.allow, /GET/);
  assert.equal(JSON.parse(Buffer.concat(chunks).toString()).error, "method_not_allowed");
  assert.equal(upstreamHits, beforeHits);
});

test("rejects oversized Content-Length before opening an upstream request", async () => {
  const beforeHits = upstreamHits;
  const response = await fetch(url("/rest/v1/example"), fetchOptions("POST", {
    headers: { "content-type": "text/plain", "content-length": "9" },
    body: "123456789",
    duplex: "half"
  }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "request_body_too_large");
  assert.equal(upstreamHits, beforeHits);
});

test("caps streamed chunked bodies even when Content-Length is absent", async () => {
  const response = await new Promise((resolve, reject) => {
    const req = http.request(url("/rest/v1/example"), {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "text/plain" }
    }, resolve);
    req.on("error", reject);
    req.write("123456");
    req.end("789");
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(response.statusCode, 413);
  assert.equal(JSON.parse(Buffer.concat(chunks).toString()).error, "request_body_too_large");
});

test("times out a slow upstream and returns a bounded diagnostic response", async () => {
  upstreamDelayMs = 250;
  try {
    const response = await fetch(url("/rest/v1/example"), fetchOptions("GET"));
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error, "upstream_timeout");
    assert.ok(response.headers.get("x-request-id"));
  } finally {
    upstreamDelayMs = 0;
  }
});

test("forwards an allowed request to the loopback upstream", async () => {
  const response = await fetch(url("/rest/v1/example"), fetchOptions("GET"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("allows bounded storage uploads above the ordinary API body limit", async () => {
  const beforeHits = upstreamHits;
  const response = await fetch(url("/storage/v1/object/yare-class-materials/student/photo.jpg"), fetchOptions("POST", {
    headers: { "content-type": "application/octet-stream" },
    body: "123456789"
  }));
  assert.equal(response.status, 200);
  assert.equal(upstreamHits, beforeHits + 1);
});

test("still rejects storage uploads above their separate configured limit", async () => {
  const beforeHits = upstreamHits;
  const response = await fetch(url("/storage/v1/object/yare-class-materials/student/photo.jpg"), fetchOptions("POST", {
    headers: { "content-type": "application/octet-stream" },
    body: "12345678901234567"
  }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "request_body_too_large");
  assert.equal(upstreamHits, beforeHits);
});

test("aborts a pending upstream request when its loopback client disconnects", async () => {
  const slowProxy = createProxyServer({
    upstreamOrigin: `http://${LOCALHOST}:${upstreamPort}`,
    allowedOrigins: new Set([ORIGIN]),
    maxBodyBytes: 8,
    requestBodyTimeoutMs: 500,
    upstreamTimeoutMs: 2000
  });
  const slowProxyPort = await listen(slowProxy);
  upstreamDelayMs = 1000;
  const upstreamArrived = new Promise(resolve => { onUpstreamArrival = resolve; });
  const upstreamAborted = new Promise(resolve => { onUpstreamResponseAbort = resolve; });
  const clientRequest = http.request(`http://${LOCALHOST}:${slowProxyPort}/rest/v1/example`, {
    method: "GET",
    headers: { origin: ORIGIN }
  }, response => response.resume());
  clientRequest.on("error", () => {});
  clientRequest.end();
  try {
    await upstreamArrived;
    clientRequest.destroy();
    await Promise.race([
      upstreamAborted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream was not aborted")), 600))
    ]);
  } finally {
    upstreamDelayMs = 0;
    onUpstreamArrival = undefined;
    onUpstreamResponseAbort = undefined;
  }
});
