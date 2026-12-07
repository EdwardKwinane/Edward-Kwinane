import { test, expect } from "@playwright/test";
import { Readable } from "node:stream";
import handler, { type LisaEnv } from "../api/lisa";

/**
 * Adapter-level tests for the Vercel Lisa function (`api/lisa.ts`).
 *
 * The n8n webhook is replaced with an injected fetch implementation, so these
 * tests never touch the network, credentials or an AI provider. They cover the
 * same request gates as Stage 1 plus the new upstream contract: auth header,
 * session id, JSON/SSE reply shapes, rate limiting and fail-closed errors.
 */

function makeReq(body: string, headers: Record<string, string>, method = "POST") {
  const seen = { reads: 0 };
  const stream = new Readable({
    autoDestroy: false,
    read() {
      seen.reads += 1;
      this.push(Buffer.from(body, "utf8"));
      this.push(null);
    },
  }) as Readable & { method: string; headers: Record<string, string> };
  stream.method = method;
  stream.headers = headers;
  return { req: stream, seen };
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(name: string, value: string | number) {
      res.headers[name.toLowerCase()] = String(value);
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
    },
  };
  return res;
}

function headers(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    origin: "https://portfolio.example.com",
    host: "portfolio.example.com",
    "content-type": "application/json",
    ...overrides,
  };
}

const ENV: LisaEnv = {
  LISA_N8N_WEBHOOK_URL: "https://n8n.example.com/webhook/test-webhook/chat",
  LISA_N8N_BASIC_AUTH_USER: "lisa",
  LISA_N8N_BASIC_AUTH_PASSWORD: "test-password",
};

const VALID_MESSAGE = "What services do you offer?";

interface FetchCall {
  url: string;
  init: RequestInit;
}

type FetchStub = (url: string, init: RequestInit) => Promise<Response>;

function stubFetch(impl: FetchStub): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return impl(url, requestInit);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function sseResponse(...events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Mirrors n8n's real streaming shape: newline-delimited JSON, `application/json`. */
function ndjsonResponse(...events: unknown[]): Response {
  const body = events.map((event) => `${JSON.stringify(event)}\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const allowAll = async () => ({ allowed: true }) as const;

async function call(
  body: unknown,
  options: {
    env?: LisaEnv;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    method?: string;
    headerOverrides?: Record<string, string>;
    checkRateLimit?: (ip: string) => Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
  } = {},
) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const { req } = makeReq(raw, headers(options.headerOverrides), options.method ?? "POST");
  const res = makeRes();
  const fallback = stubFetch(async () => jsonResponse({ output: "unused" }));
  await handler(req as never, res as never, {
    env: options.env ?? ENV,
    fetchImpl: options.fetchImpl ?? fallback.fetchImpl,
    timeoutMs: options.timeoutMs,
    checkRateLimit: options.checkRateLimit ?? allowAll,
  });
  return res;
}

test("rejects non-POST methods without reading the body", async () => {
  const { req, seen } = makeReq(JSON.stringify({ message: VALID_MESSAGE }), headers(), "GET");
  const res = makeRes();
  await handler(req as never, res as never, { env: ENV, checkRateLimit: allowAll });

  expect(res.statusCode).toBe(405);
  expect(res.headers["allow"]).toBe("POST");
  expect((res.body as { kind: string }).kind).toBe("error");
  expect(seen.reads).toBe(0);
});

test("rejects a missing Origin header", async () => {
  const { req } = makeReq(JSON.stringify({ message: VALID_MESSAGE }), headers({ origin: "" }));
  const res = makeRes();
  await handler(req as never, res as never, { env: ENV, checkRateLimit: allowAll });
  expect(res.statusCode).toBe(403);
});

test("rejects a cross-origin request", async () => {
  const { req } = makeReq(
    JSON.stringify({ message: VALID_MESSAGE }),
    headers({ origin: "https://attacker.example" }),
  );
  const res = makeRes();
  await handler(req as never, res as never, { env: ENV, checkRateLimit: allowAll });
  expect(res.statusCode).toBe(403);
});

test("rejects a non-JSON content type", async () => {
  const { req } = makeReq(
    JSON.stringify({ message: VALID_MESSAGE }),
    headers({ "content-type": "text/plain" }),
  );
  const res = makeRes();
  await handler(req as never, res as never, { env: ENV, checkRateLimit: allowAll });
  expect(res.statusCode).toBe(415);
});

test("enforces the body cap on original bytes", async () => {
  const body = JSON.stringify({ message: "x".repeat(9000) });
  const { req } = makeReq(body, headers());
  const res = makeRes();
  await handler(req as never, res as never, { env: ENV, checkRateLimit: allowAll });
  expect(res.statusCode).toBe(413);
  expect(res.headers["connection"]).toBe("close");
});

test("rejects invalid JSON", async () => {
  const res = await call("{not json");
  expect(res.statusCode).toBe(400);
  expect((res.body as { error: string }).error).toBe("invalid_json");
});

test("requires a non-empty message", async () => {
  for (const payload of [{}, { message: "" }, { message: "   " }, { message: 42 }]) {
    const res = await call(payload);
    expect(res.statusCode).toBe(400);
    expect((res.body as { kind: string }).kind).toBe("validation_error");
  }
});

test("rejects an over-long message", async () => {
  const res = await call({ message: "x".repeat(1001) });
  expect(res.statusCode).toBe(400);
  expect((res.body as { kind: string }).kind).toBe("validation_error");
});

test("fails closed without configuration and never calls upstream", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const res = await call({ message: VALID_MESSAGE }, { env: {}, fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
  expect(fetchStub.calls).toHaveLength(0);
});

test("rejects a non-https webhook URL", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const res = await call(
    { message: VALID_MESSAGE },
    { env: { ...ENV, LISA_N8N_WEBHOOK_URL: "http://n8n.example.com/webhook/test/chat" }, fetchImpl: fetchStub.fetchImpl },
  );

  expect(res.statusCode).toBe(503);
  expect(fetchStub.calls).toHaveLength(0);
});

test("sends one authenticated request with action, message and session id", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "Edward is an AI Implementation Specialist." }));
  const sessionId = "session_12345678";
  const res = await call(
    { message: `  ${VALID_MESSAGE}  `, sessionId },
    { fetchImpl: fetchStub.fetchImpl },
  );

  expect(res.statusCode).toBe(200);
  expect((res.body as { kind: string }).kind).toBe("success");
  expect((res.body as { reply: string }).reply).toBe("Edward is an AI Implementation Specialist.");
  expect((res.body as { retryAfterSeconds: null }).retryAfterSeconds).toBeNull();

  expect(fetchStub.calls).toHaveLength(1);
  const [{ url, init }] = fetchStub.calls;
  expect(url).toBe(ENV.LISA_N8N_WEBHOOK_URL);
  expect(init.method).toBe("POST");
  expect(init.redirect).toBe("error");

  const sentHeaders = init.headers as Record<string, string>;
  expect(sentHeaders.authorization).toBe(
    `Basic ${Buffer.from("lisa:test-password", "utf8").toString("base64")}`,
  );
  expect(sentHeaders.accept).toContain("text/event-stream");

  const sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
  expect(sentBody.action).toBe("sendMessage");
  expect(sentBody.chatInput).toBe(VALID_MESSAGE); // trimmed
  expect(sentBody.sessionId).toBe(sessionId);
});

test("marks responses no-store and disables MIME sniffing", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "ok" }));
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(200);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
});

test("replaces an invalid session id with a random one", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "ok" }));
  await call({ message: VALID_MESSAGE, sessionId: "x" }, { fetchImpl: fetchStub.fetchImpl });

  const sentBody = JSON.parse(String(fetchStub.calls[0].init.body)) as Record<string, unknown>;
  expect(sentBody.sessionId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  expect(sentBody.sessionId).not.toBe("x");
});

test("parses n8n's newline-delimited JSON stream into a single message", async () => {
  const fetchStub = stubFetch(async () =>
    ndjsonResponse(
      { type: "begin", metadata: { nodeName: "Lisa AI Agent" } },
      { type: "item", content: "Edward Kwinane is an", metadata: { nodeName: "Lisa AI Agent" } },
      { type: "item", content: " AI Implementation Specialist." },
      { type: "end" },
    ),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(200);
  expect((res.body as { reply: string }).reply).toBe(
    "Edward Kwinane is an AI Implementation Specialist.",
  );
});

test("rejects a newline-delimited error event without leaking details", async () => {
  const fetchStub = stubFetch(async () =>
    ndjsonResponse(
      { type: "begin" },
      { type: "error", content: "Workflow execution failed: secret stack" },
    ),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(503);
  expect(JSON.stringify(res.body)).not.toContain("secret stack");
});

test("parses a streaming SSE reply into a single message", async () => {
  const fetchStub = stubFetch(async () =>
    sseResponse(
      { type: "begin" },
      { type: "item", content: "Edward builds " },
      { type: "item", content: "practical AI solutions." },
      { type: "end" },
    ),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(200);
  expect((res.body as { reply: string }).reply).toBe("Edward builds practical AI solutions.");
});

test("rejects a streaming error event without leaking details", async () => {
  const fetchStub = stubFetch(async () =>
    sseResponse({ type: "begin" }, { type: "error", content: "Workflow execution failed" }),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
});

test("maps an upstream 429 to the existing rate-limited contract", async () => {
  const fetchStub = stubFetch(async () =>
    jsonResponse({ message: "Too many requests" }, 429, { "retry-after": "120" }),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(429);
  expect(res.headers["retry-after"]).toBe("120");
  expect(res.body).toEqual({ kind: "rate_limited", retryAfterSeconds: 120 });
});

test("fails closed on upstream auth and server errors", async () => {
  for (const status of [401, 403, 500, 502]) {
    const fetchStub = stubFetch(async () => jsonResponse({ message: "nope" }, status));
    const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });
    expect(res.statusCode).toBe(503);
    expect((res.body as { kind: string }).kind).toBe("unavailable");
  }
});

test("fails closed on a network error", async () => {
  const fetchStub = stubFetch(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
});

test("fails closed on timeout", async () => {
  const fetchStub = stubFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const res = await call(
    { message: VALID_MESSAGE },
    { fetchImpl: fetchStub.fetchImpl, timeoutMs: 20 },
  );

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
});

test("rejects empty, malformed and over-long upstream replies", async () => {
  for (const payload of [{}, { output: "" }, { output: "   " }, "not json", { output: "x".repeat(6001) }]) {
    const fetchStub = stubFetch(async () => jsonResponse(payload));
    const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });
    expect(res.statusCode).toBe(503);
    expect((res.body as { kind: string }).kind).toBe("unavailable");
  }
});

test("returns 413 with connection close for oversized body", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const body = JSON.stringify({ message: "x".repeat(9000) });
  const { req } = makeReq(body, headers());
  const res = makeRes();
  let destroyed = false;
  (req as any).destroy = () => { destroyed = true; };
  (res as any).on = (event: string, cb: () => void) => { if (event === "finish") cb(); };

  await handler(req as never, res as never, { env: ENV, fetchImpl: fetchStub.fetchImpl, checkRateLimit: allowAll });

  expect(res.statusCode).toBe(413);
  expect(res.headers["connection"]).toBe("close");
  expect((res.body as { kind: string }).kind).toBe("error");
  expect(fetchStub.calls).toHaveLength(0);
  expect(destroyed).toBe(true);
});

test("never exposes the webhook URL, credentials or upstream body", async () => {
  const fetchStub = stubFetch(async () =>
    jsonResponse({ output: "A grounded answer.", internal: "https://n8n.example.com/secret" }),
  );
  const res = await call({ message: VALID_MESSAGE }, { fetchImpl: fetchStub.fetchImpl });
  const serialized = JSON.stringify(res.body);

  expect(serialized).not.toContain("n8n.example.com");
  expect(serialized).not.toContain("test-password");
  expect(serialized).not.toContain("Basic ");
  expect(serialized).not.toContain("internal");
});

test("enforces the server-side rate limit before calling upstream", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const res = await call(
    { message: VALID_MESSAGE },
    {
      fetchImpl: fetchStub.fetchImpl,
      checkRateLimit: async () => ({ allowed: false, retryAfterSeconds: 42 }),
    },
  );

  expect(res.statusCode).toBe(429);
  expect(res.headers["retry-after"]).toBe("42");
  expect(res.body).toEqual({ kind: "rate_limited", retryAfterSeconds: 42 });
  expect(fetchStub.calls).toHaveLength(0);
});

test("fails closed when the rate limiter is not configured", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const { req } = makeReq(JSON.stringify({ message: VALID_MESSAGE }), headers());
  const res = makeRes();

  await handler(req as never, res as never, { env: ENV, fetchImpl: fetchStub.fetchImpl });

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
  expect(fetchStub.calls).toHaveLength(0);
});

test("fails closed when the rate limiter errors", async () => {
  const fetchStub = stubFetch(async () => jsonResponse({ output: "should not happen" }));
  const res = await call(
    { message: VALID_MESSAGE },
    {
      fetchImpl: fetchStub.fetchImpl,
      checkRateLimit: async () => {
        throw new Error("redis unavailable");
      },
    },
  );

  expect(res.statusCode).toBe(503);
  expect((res.body as { kind: string }).kind).toBe("unavailable");
  expect(fetchStub.calls).toHaveLength(0);
});

test("rate-limits on the server-derived client IP, not a browser value", async () => {
  const seen: string[] = [];
  const fetchStub = stubFetch(async () => jsonResponse({ output: "ok" }));
  const res = await call(
    { message: VALID_MESSAGE, ip: "1.2.3.4", clientIp: "1.2.3.4" },
    {
      fetchImpl: fetchStub.fetchImpl,
      headerOverrides: { "x-vercel-forwarded-for": "203.0.113.9" },
      checkRateLimit: async (ip) => {
        seen.push(ip);
        return { allowed: true };
      },
    },
  );

  expect(res.statusCode).toBe(200);
  expect(seen).toEqual(["203.0.113.9"]);
});
