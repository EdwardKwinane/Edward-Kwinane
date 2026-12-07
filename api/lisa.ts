/**
 * Vercel serverless adapter for the Lisa chat endpoint (`POST /api/lisa`).
 *
 * The browser only ever talks to this same-origin endpoint. When configured,
 * this function makes one authenticated server-to-server request to the n8n
 * Chat Trigger webhook and normalises the reply into the stable response
 * contract the widget already understands:
 *
 *   { kind: "success", reply, retryAfterSeconds: null }
 *   { kind: "rate_limited", retryAfterSeconds }
 *   { kind: "unavailable" }
 *
 * Fail closed: missing/invalid configuration or any upstream failure returns
 * 503 rather than falling back to invented content. The n8n URL, webhook id,
 * Basic Auth credentials and upstream error details never reach the browser.
 *
 * Reuses the contact endpoint's origin/content-type rules so the two
 * endpoints cannot drift apart.
 *
 * Privacy: message content is never logged or stored; only header-free status
 * codes and configuration key names are logged.
 */
import { Redis } from "@upstash/redis";
import { isJsonContentType } from "../src/lib/contact/rules.js";
import { sameOrigin } from "../src/lib/contact/handler.js";

/** Minimal structural types — avoids taking a dependency on @vercel/node. */
type VercelRequestLike = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Raw body stream (Node IncomingMessage); never touch the lazy `body` getter. */
  on(event: "data" | "end" | "error", listener: (...args: unknown[]) => void): unknown;
  pause?(): unknown;
  destroy?(error?: Error): void;
};

type VercelResponseLike = {
  status(code: number): VercelResponseLike;
  setHeader(name: string, value: string | number): VercelResponseLike;
  json(payload: unknown): void;
  on?(event: "finish", listener: () => void): unknown;
};

type RawBodyResult = { tooLarge: true } | { tooLarge: false; body: string };

export interface LisaEnv {
  /** Full production Chat Trigger webhook URL (must be https). */
  LISA_N8N_WEBHOOK_URL?: string;
  LISA_N8N_BASIC_AUTH_USER?: string;
  LISA_N8N_BASIC_AUTH_PASSWORD?: string;
  /** Optional request timeout in milliseconds (default 30000). */
  LISA_N8N_TIMEOUT_MS?: string;
  /** Existing contact-form Upstash database, reused for Lisa rate limiting. */
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  /** HMAC salt for the server-derived, hashed rate-limit identifier. */
  RL_SALT?: string;
}

export type LisaRateLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export interface LisaHandlerDeps {
  /** Injected for tests; production uses the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests; production uses process.env. */
  env?: LisaEnv;
  /** Injected for tests; overrides LISA_N8N_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Injected for tests; production uses the Upstash-backed limiter. */
  checkRateLimit?: (clientIp: string) => Promise<LisaRateLimitDecision>;
}

const MAX_BODY_BYTES = 8 * 1024;
const MAX_MESSAGE_CHARS = 1000;
const MAX_UPSTREAM_BYTES = 256 * 1024;
const MAX_REPLY_CHARS = 6000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Owner-approved Lisa limits (LISA_Specification_v3 §6): the Vercel function is
 * the sole rate-limiting authority. Values match the existing contact endpoint
 * but use a separate Redis key namespace so the two budgets never collide.
 */
const LISA_RATE_LIMITS = {
  perIpTenMinutes: { windowMs: 10 * 60 * 1000, max: 5 },
  perIpDay: { windowMs: 24 * 60 * 60 * 1000, max: 20 },
  globalDay: { windowMs: 24 * 60 * 60 * 1000, max: 50 },
} as const;

const RATE_LIMIT_KEY_PREFIX = "lisa:rl";

let redisClient: Redis | null = null;

interface N8nConfig {
  url: string;
  authorization: string;
  timeoutMs: number;
}

type UpstreamReply =
  | { status: "success"; reply: string }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "unavailable" };

function firstHeader(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").split(",")[0].trim();
}

function reject(res: VercelResponseLike, status: number, code: string): void {
  res.status(status).json({ kind: "error", error: code });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

async function hmacSha256(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Server-derived client IP. The browser never supplies this value, and only
 * its HMAC digest is ever written to Redis. `firstHeader` keeps the left-most
 * entry of forwarded chains.
 */
function clientIp(req: VercelRequestLike): string {
  return (
    firstHeader(req.headers["x-vercel-forwarded-for"]) ||
    firstHeader(req.headers["x-real-ip"]) ||
    firstHeader(req.headers["x-forwarded-for"]) ||
    "unknown"
  );
}

function collectMissingRateLimitConfig(env: LisaEnv): string[] {
  return ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "RL_SALT"].filter(
    (name) => !String(env[name as keyof LisaEnv] ?? "").trim(),
  );
}

/**
 * Builds the Upstash-backed limiter using the same sliding-window pattern as
 * `/api/contact`. Returns null when configuration is incomplete so the caller
 * can fail closed rather than silently running without abuse protection.
 */
function createRateLimiter(
  env: LisaEnv,
): ((clientIp: string) => Promise<LisaRateLimitDecision>) | null {
  if (collectMissingRateLimitConfig(env).length > 0) return null;

  const client = (redisClient ??= new Redis({
    url: String(env.UPSTASH_REDIS_REST_URL),
    token: String(env.UPSTASH_REDIS_REST_TOKEN),
  }));
  const salt = String(env.RL_SALT);

  return async (ip: string): Promise<LisaRateLimitDecision> => {
    const ipHash = await hmacSha256(salt, `ip:${ip}`);
    const now = Date.now();
    const ip10mKey = `${RATE_LIMIT_KEY_PREFIX}:ip10m:${ipHash}`;
    const ipDayKey = `${RATE_LIMIT_KEY_PREFIX}:ipday:${ipHash}`;
    const globalKey = `${RATE_LIMIT_KEY_PREFIX}:global`;

    // One round trip: trim stale members, read each rolling window and its
    // oldest member so Retry-After is precise.
    const read = client.pipeline();
    read.zremrangebyscore(ip10mKey, 0, now - LISA_RATE_LIMITS.perIpTenMinutes.windowMs);
    read.zcard(ip10mKey);
    read.zremrangebyscore(ipDayKey, 0, now - LISA_RATE_LIMITS.perIpDay.windowMs);
    read.zcard(ipDayKey);
    read.zremrangebyscore(globalKey, 0, now - LISA_RATE_LIMITS.globalDay.windowMs);
    read.zcard(globalKey);
    read.zrange(ip10mKey, "-inf", "+inf", { byScore: true, withScores: true, offset: 0, count: 1 });
    read.zrange(ipDayKey, "-inf", "+inf", { byScore: true, withScores: true, offset: 0, count: 1 });
    read.zrange(globalKey, "-inf", "+inf", { byScore: true, withScores: true, offset: 0, count: 1 });
    const results = (await read.exec()) as unknown[];

    const count = (i: number): number => Number(results[i]) || 0;
    const oldestScore = (i: number): number | null => {
      const entry = results[i] as string[] | null;
      return entry && entry.length >= 2 ? Number(entry[1]) : null;
    };

    const limits: Array<{ count: number; max: number; windowMs: number; oldestIndex: number }> = [
      {
        count: count(1),
        max: LISA_RATE_LIMITS.perIpTenMinutes.max,
        windowMs: LISA_RATE_LIMITS.perIpTenMinutes.windowMs,
        oldestIndex: 6,
      },
      {
        count: count(3),
        max: LISA_RATE_LIMITS.perIpDay.max,
        windowMs: LISA_RATE_LIMITS.perIpDay.windowMs,
        oldestIndex: 7,
      },
      {
        count: count(5),
        max: LISA_RATE_LIMITS.globalDay.max,
        windowMs: LISA_RATE_LIMITS.globalDay.windowMs,
        oldestIndex: 8,
      },
    ];
    const binding = limits.find((limit) => limit.count >= limit.max);
    if (binding) {
      const oldest = oldestScore(binding.oldestIndex);
      const retryAfterMs =
        oldest === null ? binding.windowMs : Math.max(0, oldest + binding.windowMs - now);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    // Check-then-add: under genuine concurrency two requests can both pass the
    // read, so caps are best-effort at this traffic level (same trade-off as
    // the contact endpoint).
    const write = client.pipeline();
    write.zadd(ip10mKey, { score: now, member: `${now}:${crypto.randomUUID()}` });
    write.zadd(ipDayKey, { score: now, member: `${now}:${crypto.randomUUID()}` });
    write.zadd(globalKey, { score: now, member: `${now}:${crypto.randomUUID()}` });
    write.expire(ip10mKey, Math.ceil(LISA_RATE_LIMITS.perIpTenMinutes.windowMs / 1000));
    write.expire(ipDayKey, Math.ceil(LISA_RATE_LIMITS.perIpDay.windowMs / 1000));
    write.expire(globalKey, Math.ceil(LISA_RATE_LIMITS.globalDay.windowMs / 1000));
    await write.exec();
    return { allowed: true };
  };
}

function createSessionId(): string {
  const cryptoImpl = globalThis.crypto;
  if (cryptoImpl && typeof cryptoImpl.randomUUID === "function") {
    return cryptoImpl.randomUUID();
  }
  if (cryptoImpl && typeof cryptoImpl.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoImpl.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function collectMissingConfig(env: LisaEnv): string[] {
  const missing = ["LISA_N8N_WEBHOOK_URL", "LISA_N8N_BASIC_AUTH_USER", "LISA_N8N_BASIC_AUTH_PASSWORD"]
    .filter((name) => !String(env[name as keyof LisaEnv] ?? "").trim());
  return missing.length > 0 ? missing : ["invalid_LISA_N8N_WEBHOOK_URL"];
}

/**
 * Resolves the server-only n8n connection settings. Requires https and a
 * non-empty Basic Auth pair; otherwise the endpoint fails closed.
 */
function resolveConfig(env: LisaEnv, timeoutOverride?: number): N8nConfig | null {
  const url = String(env.LISA_N8N_WEBHOOK_URL ?? "").trim();
  const user = String(env.LISA_N8N_BASIC_AUTH_USER ?? "").trim();
  const password = String(env.LISA_N8N_BASIC_AUTH_PASSWORD ?? "");
  if (!url || !user || !password) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;

  const envTimeout = Number(env.LISA_N8N_TIMEOUT_MS);
  const configuredTimeout =
    Number.isFinite(envTimeout) && envTimeout > 0
      ? clamp(envTimeout, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
  const timeoutMs = timeoutOverride === undefined ? configuredTimeout : Math.max(1, timeoutOverride);

  return {
    url: parsed.toString(),
    authorization: `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`,
    timeoutMs,
  };
}

/**
 * Consumes the raw request stream with a strict byte counter BEFORE any JSON
 * parsing. Pauses (never destroys) the stream once the cap is exceeded so the
 * client still receives the 413.
 */
function readRawBody(req: VercelRequestLike, maxBytes: number): Promise<RawBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (result: RawBodyResult): void => {
      if (settled) return;
      settled = true;
      req.pause?.();
      resolve(result);
    };
    req.on("data", (chunk: unknown) => {
      total += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (total > maxBytes) {
        settle({ tooLarge: true });
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    req.on("end", () => settle({ tooLarge: false, body: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => settle({ tooLarge: false, body: "" }));
  });
}

/**
 * Used on the 413 path, where the remaining body is deliberately unconsumed.
 * The response is sent with `connection: close`; where the response object
 * emits "finish" (Node ServerResponse), the request stream is released only
 * after the response has been flushed so the client still receives the 413.
 */
function closeRequestAfterResponse(req: VercelRequestLike, res: VercelResponseLike): void {
  if (typeof res.on === "function") {
    res.on("finish", () => req.destroy?.());
  }
}

/** Reads an upstream response with a hard byte cap so a broken reply cannot buffer forever. */
async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation failures.
        }
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseRetryAfter(value: string | null): number {
  if (!value) return 60;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return clamp(Math.ceil(seconds), 1, 3600);
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return clamp(Math.ceil((date - Date.now()) / 1000), 1, 3600);
  return 60;
}

function pickReply(record: Record<string, unknown>): string | null {
  for (const key of ["output", "reply", "text", "message", "response"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** Handles both `lastNode` JSON responses and the Agent's `{ output }` shape. */
function parseJsonReply(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  if (Array.isArray(parsed)) {
    const first = parsed[0];
    return first && typeof first === "object" && !Array.isArray(first)
      ? pickReply(first as Record<string, unknown>)
      : null;
  }

  const record = parsed as Record<string, unknown>;
  const direct = pickReply(record);
  if (direct) return direct;

  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return pickReply(data as Record<string, unknown>);
  }
  return null;
}

/**
 * Normalises the Chat Trigger's streamed answer.
 *
 * Streaming mode sends newline-delimited JSON objects
 * (`{"type":"item","content":"..."}`) with an `application/json` content type;
 * some deployments SSE-frame each object with a `data:` prefix instead.
 * `begin`/`end` events are ignored and an `error` event rejects the reply
 * without leaking upstream details. `lastNode` responses arrive as a single
 * JSON object (`{ output: "..." }`), which is handled first.
 */
function parseReply(raw: string): string | null {
  // Fast path: one JSON document. NDJSON fails to parse as a whole and falls
  // through to the line-by-line stream parser below.
  const direct = parseJsonReply(raw);
  if (direct) return direct;

  let output = "";
  let errorEvent = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
    if (!payload || payload === "[DONE]") continue;

    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;

    const record = event as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (type === "error") {
      errorEvent = true;
      continue;
    }
    if (typeof record.content === "string") output += record.content;
    else if (typeof record.output === "string") output += record.output;
  }

  if (errorEvent) return null;
  return output.trim() ? output : null;
}

function normalizeReply(reply: string): string | null {
  const trimmed = reply.replace(/\r\n/g, "\n").trim();
  if (!trimmed || trimmed.length > MAX_REPLY_CHARS) return null;
  // Never surface n8n execution failures as assistant answers.
  if (/^(workflow execution failed|execution failed|there was an error|error:|stack trace)\b/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** One authenticated server-to-server request to the n8n Chat Trigger. */
async function callN8n(
  config: N8nConfig,
  message: string,
  sessionId: string,
  fetchImpl: typeof fetch,
): Promise<UpstreamReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetchImpl(config.url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        authorization: config.authorization,
      },
      body: JSON.stringify({
        action: "sendMessage",
        sessionId,
        chatInput: message,
      }),
      signal: controller.signal,
    });

    if (response.status === 429) {
      return {
        status: "rate_limited",
        retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
      };
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation failures.
      }
      // Status only — never the upstream body.
      console.error("lisa_upstream_status", response.status);
      return { status: "unavailable" };
    }

    const raw = await readCapped(response, MAX_UPSTREAM_BYTES);
    if (raw === null) return { status: "unavailable" };

    const reply = parseReply(raw);
    const normalized = reply === null ? null : normalizeReply(reply);
    return normalized ? { status: "success", reply: normalized } : { status: "unavailable" };
  } catch {
    // Network error, redirect refusal or timeout. Never log the message.
    console.error("lisa_upstream_unreachable");
    return { status: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(
  req: VercelRequestLike,
  res: VercelResponseLike,
  deps: LisaHandlerDeps = {},
): Promise<void> {
  const env: LisaEnv = deps.env ?? process.env;

  try {
    // Visitor messages must never be cached by a browser, proxy or CDN, and
    // JSON responses must not be MIME-sniffed.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    if ((req.method ?? "").toUpperCase() !== "POST") {
      res.setHeader("Allow", "POST");
      reject(res, 405, "method_not_allowed");
      return;
    }

    const origin = firstHeader(req.headers["origin"]);
    const host = firstHeader(req.headers["host"]);
    if (!origin || !host || !sameOrigin(origin, host)) {
      reject(res, 403, "forbidden");
      return;
    }

    if (!isJsonContentType(firstHeader(req.headers["content-type"]))) {
      reject(res, 415, "unsupported_media_type");
      return;
    }

    const raw = await readRawBody(req, MAX_BODY_BYTES);
    if (raw.tooLarge) {
      res.setHeader("connection", "close");
      reject(res, 413, "too_large");
      closeRequestAfterResponse(req, res);
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw.body);
    } catch {
      reject(res, 400, "invalid_json");
      return;
    }

    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      reject(res, 400, "invalid_body");
      return;
    }

    const record = payload as Record<string, unknown>;
    const message = record.message;
    if (typeof message !== "string" || message.trim().length === 0) {
      res.status(400).json({ kind: "validation_error", error: "Message is required" });
      return;
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      res.status(400).json({
        kind: "validation_error",
        error: `Message must be ${MAX_MESSAGE_CHARS} characters or fewer`,
      });
      return;
    }

    // Abuse protection: Vercel is the sole rate-limiting authority. If the
    // limiter is unconfigured or unavailable the endpoint fails closed rather
    // than serving unlimited traffic.
    const limiter = deps.checkRateLimit ?? createRateLimiter(env);
    if (!limiter) {
      console.error("lisa_misconfigured", JSON.stringify(collectMissingRateLimitConfig(env)));
      res.status(503).json({ kind: "unavailable" });
      return;
    }
    let decision: LisaRateLimitDecision;
    try {
      decision = await limiter(clientIp(req));
    } catch {
      console.error("lisa_rate_limit_unavailable");
      res.status(503).json({ kind: "unavailable" });
      return;
    }
    if (!decision.allowed) {
      res.setHeader("Retry-After", decision.retryAfterSeconds);
      res.status(429).json({
        kind: "rate_limited",
        retryAfterSeconds: decision.retryAfterSeconds,
      });
      return;
    }

    // A stable per-browser-session id (never persisted) keys n8n's memory.
    // Missing or malformed ids fall back to a single-turn random id.
    const suppliedSession = record.sessionId;
    const sessionId =
      typeof suppliedSession === "string" && SESSION_ID_PATTERN.test(suppliedSession)
        ? suppliedSession
        : createSessionId();

    const config = resolveConfig(env, deps.timeoutMs);
    if (!config) {
      // Misconfigured deployment: log key names only, never values.
      console.error("lisa_misconfigured", JSON.stringify(collectMissingConfig(env)));
      res.status(503).json({ kind: "unavailable" });
      return;
    }

    const upstream = await callN8n(
      config,
      message.trim(),
      sessionId,
      deps.fetchImpl ?? fetch,
    );

    if (upstream.status === "success") {
      res.status(200).json({ kind: "success", reply: upstream.reply, retryAfterSeconds: null });
      return;
    }
    if (upstream.status === "rate_limited") {
      res.setHeader("Retry-After", upstream.retryAfterSeconds);
      res.status(429).json({
        kind: "rate_limited",
        retryAfterSeconds: upstream.retryAfterSeconds,
      });
      return;
    }
    res.status(503).json({ kind: "unavailable" });
  } catch {
    // Never leak internals to the visitor.
    reject(res, 503, "unavailable");
  }
}
