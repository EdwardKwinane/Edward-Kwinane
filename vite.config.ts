import { defineConfig, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { generateMockReply } from "./src/lib/lisa/mockReplies";

const LISA_PATH = "/api/lisa";
const MAX_BODY_BYTES = 8 * 1024;

/**
 * Dev/preview stand-in for the Vercel serverless `api/lisa.ts` function.
 *
 * Production keeps the real same-origin endpoint; this only exists so the
 * widget works under `vite dev` / `vite preview`, where `/api/*` is not
 * served. It intentionally mirrors the adapter's response shape and never
 * touches an AI provider, the n8n workflow or any secret.
 */
function lisaMockApi(): Plugin {
  const middleware: Connect.NextHandleFunction = (req, res, next) => {
    if (!req.url || !req.url.startsWith(LISA_PATH)) {
      next();
      return;
    }

    if ((req.method ?? "").toUpperCase() !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ kind: "error", error: "method_not_allowed" }));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (tooLarge) {
        res.statusCode = 413;
        res.end(JSON.stringify({ kind: "error", error: "too_large" }));
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ kind: "error", error: "invalid_json" }));
        return;
      }

      const message =
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>).message
          : undefined;

      if (typeof message !== "string" || message.trim().length === 0) {
        res.statusCode = 400;
        res.end(JSON.stringify({ kind: "validation_error", error: "Message is required" }));
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          kind: "success",
          reply: generateMockReply(message.trim()),
          retryAfterSeconds: null,
        }),
      );
    });
  };

  return {
    name: "lisa-mock-api",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [react(), lisaMockApi()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
