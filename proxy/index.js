const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { Transform } = require("node:stream");

const PORT = Number(process.env.PORT || 10000);
const SUPABASE_ORIGIN = "https://wcntoueuhgsfkunannpx.supabase.co";
const ALLOWED_ORIGINS = new Set([
  "https://mahdinezami123411-a11y.github.io"
]);
const ALLOWED_PREFIXES = [
  "/auth/v1/",
  "/rest/v1/",
  "/functions/v1/",
  "/storage/v1/",
  "/realtime/v1/"
];
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_STORAGE_UPLOAD_BYTES = 300 * 1024 * 1024;
const DEFAULT_REQUEST_BODY_TIMEOUT_MS = 30000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 25000;
const DEFAULT_STORAGE_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

function corsHeaders(origin, allowedOrigins) {
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version, prefer, range, accept, accept-profile, content-profile, x-upsert",
    "Access-Control-Expose-Headers": "content-range, range, x-total-count, x-supabase-api-version",
    "Access-Control-Max-Age": "600"
  };
  if (origin && allowedOrigins.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function jsonResponse(res, status, payload, cors, requestId, extraHeaders = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
    ...cors,
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function routeFamily(pathname) {
  const prefix = ALLOWED_PREFIXES.find(candidate => pathname.startsWith(candidate));
  return prefix ? prefix.split("/")[1] : "other";
}

function diagnostic(event, fields) {
  // Deliberately excludes URL/query, origin, headers, body, account identifiers and errors.
  console.error(JSON.stringify({ event, ...fields }));
}

function createProxyServer(options = {}) {
  const upstreamOrigin = options.upstreamOrigin || SUPABASE_ORIGIN;
  const allowedOrigins = options.allowedOrigins || ALLOWED_ORIGINS;
  const maxBodyBytes = Number.isSafeInteger(options.maxBodyBytes) && options.maxBodyBytes >= 0
    ? options.maxBodyBytes
    : DEFAULT_MAX_BODY_BYTES;
  const maxStorageUploadBytes = Number.isSafeInteger(options.maxStorageUploadBytes) && options.maxStorageUploadBytes >= 0
    ? options.maxStorageUploadBytes
    : DEFAULT_MAX_STORAGE_UPLOAD_BYTES;
  const storageUploadTimeoutMs = Number.isSafeInteger(options.storageUploadTimeoutMs) && options.storageUploadTimeoutMs > 0
    ? options.storageUploadTimeoutMs
    : DEFAULT_STORAGE_UPLOAD_TIMEOUT_MS;
  const requestBodyTimeoutMs = Number.isSafeInteger(options.requestBodyTimeoutMs) && options.requestBodyTimeoutMs > 0
    ? options.requestBodyTimeoutMs
    : DEFAULT_REQUEST_BODY_TIMEOUT_MS;
  const upstreamTimeoutMs = Number.isSafeInteger(options.upstreamTimeoutMs) && options.upstreamTimeoutMs > 0
    ? options.upstreamTimeoutMs
    : DEFAULT_UPSTREAM_TIMEOUT_MS;

  return http.createServer(async (req, res) => {
    const requestId = randomUUID();
    const startedAt = Date.now();
    const origin = req.headers.origin || "";
    const cors = corsHeaders(origin, allowedOrigins);
    const requestPath = String(req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";

    // Keep the existing public liveness endpoint and its response shape unchanged.
    if (req.method === "GET" && (requestPath === "/" || requestPath === "/health")) {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...cors
      });
      return res.end(JSON.stringify({ ok: true, service: "fourami-api-proxy", health: "/health" }));
    }

    if (req.method === "OPTIONS") {
      if (!allowedOrigins.has(origin)) {
        return jsonResponse(res, 403, { error: "origin_not_allowed" }, cors, requestId);
      }
      const requestedMethod = String(req.headers["access-control-request-method"] || "").toUpperCase();
      if (requestedMethod && !ALLOWED_METHODS.has(requestedMethod)) {
        return jsonResponse(res, 405, { error: "method_not_allowed" }, cors, requestId, {
          "allow": [...ALLOWED_METHODS, "OPTIONS"].join(", ")
        });
      }
      res.writeHead(204, { ...cors, "x-request-id": requestId });
      return res.end();
    }

    if (!ALLOWED_METHODS.has(req.method)) {
      return jsonResponse(res, 405, { error: "method_not_allowed" }, cors, requestId, {
        "allow": [...ALLOWED_METHODS, "OPTIONS"].join(", ")
      });
    }

    if (!allowedOrigins.has(origin)) {
      return jsonResponse(res, 403, { error: "origin_not_allowed" }, cors, requestId);
    }

    let parsed;
    try {
      parsed = new URL(req.url, "http://proxy.local");
    } catch {
      return jsonResponse(res, 400, { error: "invalid_path" }, cors, requestId);
    }

    if (!ALLOWED_PREFIXES.some(prefix => parsed.pathname.startsWith(prefix)) || parsed.pathname.includes("..")) {
      return jsonResponse(res, 404, { error: "path_not_allowed" }, cors, requestId);
    }

    const isStorageUpload = /^\/storage\/v1\/object\//.test(parsed.pathname) && ["POST", "PUT"].includes(req.method);
    const requestMaxBodyBytes = isStorageUpload ? maxStorageUploadBytes : maxBodyBytes;
    const requestUpstreamTimeoutMs = isStorageUpload ? storageUploadTimeoutMs : upstreamTimeoutMs;
    const hasTransferEncoding = req.headers["transfer-encoding"] !== undefined;
    const contentLength = req.headers["content-length"];
    const hasDeclaredBody = hasTransferEncoding || (contentLength !== undefined && contentLength !== "0");
    const bodyAllowed = req.method !== "GET" && req.method !== "HEAD";
    if (!bodyAllowed && hasDeclaredBody) {
      return jsonResponse(res, 400, { error: "body_not_allowed" }, cors, requestId, { "connection": "close" });
    }

    if (contentLength !== undefined && bodyAllowed) {
      try {
        if (!/^\d+$/.test(String(contentLength)) || BigInt(contentLength) > BigInt(requestMaxBodyBytes)) {
          return jsonResponse(res, 413, { error: "request_body_too_large" }, cors, requestId, { "connection": "close" });
        }
      } catch {
        return jsonResponse(res, 400, { error: "invalid_content_length" }, cors, requestId, { "connection": "close" });
      }
    }

    const headers = new Headers();
    for (const name of ["authorization", "apikey", "content-type", "accept", "prefer", "range", "x-client-info", "x-supabase-api-version", "accept-profile", "content-profile", "x-upsert"]) {
      const value = req.headers[name];
      if (value) headers.set(name, value);
    }

    const controller = new AbortController();
    let bodyTooLarge = false;
    let requestBodyTimedOut = false;
    let upstreamTimedOut = false;
    let clientDisconnected = false;
    let bodyTimer;
    const upstreamTimer = setTimeout(() => {
      upstreamTimedOut = true;
      controller.abort();
    }, requestUpstreamTimeoutMs);
    upstreamTimer.unref?.();

    req.once("aborted", () => {
      clientDisconnected = true;
      controller.abort();
    });
    res.once("close", () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        controller.abort();
      }
    });

    let body;
    let limiter;
    if (bodyAllowed) {
      const armBodyTimer = () => {
        clearTimeout(bodyTimer);
        bodyTimer = setTimeout(() => {
          requestBodyTimedOut = true;
          limiter.destroy(new Error("request_body_timeout"));
          controller.abort();
        }, requestBodyTimeoutMs);
        bodyTimer.unref?.();
      };
      limiter = new Transform({
        transform(chunk, encoding, callback) {
          armBodyTimer();
          this.bytesSeen = (this.bytesSeen || 0) + chunk.length;
          if (this.bytesSeen > requestMaxBodyBytes) {
            bodyTooLarge = true;
            callback(new Error("request_body_too_large"));
            return;
          }
          callback(null, chunk);
        }
      });
      limiter.once("error", () => {
        req.unpipe(limiter);
        req.pause();
        controller.abort();
      });
      limiter.once("end", () => clearTimeout(bodyTimer));
      body = limiter;
      armBodyTimer();
      req.pipe(limiter);
    }

    try {
      const upstream = await fetch(upstreamOrigin + parsed.pathname + parsed.search, {
        method: req.method,
        headers,
        body,
        duplex: body ? "half" : undefined,
        redirect: "manual",
        signal: controller.signal
      });

      const responseHeaders = { ...cors, "cache-control": "no-store", "x-request-id": requestId };
      for (const name of ["content-type", "content-range", "accept-ranges", "etag", "location", "retry-after", "x-total-count", "content-disposition"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }

      if (upstream.status >= 500) {
        diagnostic("proxy_upstream_error", {
          request_id: requestId,
          method: req.method,
          route: routeFamily(parsed.pathname),
          status: upstream.status,
          duration_ms: Date.now() - startedAt
        });
      }

      res.writeHead(upstream.status, responseHeaders);
      if (req.method === "HEAD" || !upstream.body) return res.end();
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) {
          await new Promise((resolve, reject) => {
            const cleanup = () => {
              res.off("drain", onDrain);
              res.off("close", onClose);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onClose = () => { cleanup(); reject(new Error("client_disconnected")); };
            res.once("drain", onDrain);
            res.once("close", onClose);
          });
        }
      }
      res.end();
    } catch {
      clearTimeout(bodyTimer);
      const code = bodyTooLarge
        ? "request_body_too_large"
        : requestBodyTimedOut
          ? "request_body_timeout"
          : upstreamTimedOut
            ? "upstream_timeout"
            : clientDisconnected
              ? "client_disconnected"
              : "upstream_unavailable";
      const status = bodyTooLarge ? 413 : requestBodyTimedOut ? 408 : upstreamTimedOut ? 504 : 502;
      diagnostic("proxy_error", {
        request_id: requestId,
        method: req.method,
        route: routeFamily(parsed.pathname),
        code,
        duration_ms: Date.now() - startedAt
      });
      if (clientDisconnected || res.destroyed) return;
      if (!res.headersSent) {
        jsonResponse(res, status, { error: code }, cors, requestId,
          bodyTooLarge || requestBodyTimedOut ? { "connection": "close" } : {});
      } else {
        res.destroy();
      }
    } finally {
      clearTimeout(bodyTimer);
      clearTimeout(upstreamTimer);
    }
  });
}

if (require.main === module) {
  const server = createProxyServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log("Fourami API proxy listening on port " + PORT);
  });
}

module.exports = { createProxyServer };
