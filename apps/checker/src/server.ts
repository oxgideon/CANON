import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { z } from "zod";
import type { Checker } from "./checker.js";

/** Larger than any response that the API makes. */
const MAX_BODY = 32 * 1024 * 1024;
const key = z.string().max(300);
const confirmation = z.strictObject({ key, text: z.string().optional(), endpoint: z.string().max(100).optional(), attestation: z.string().max(10_000).optional() });
const late = z.strictObject({ key, validBefore: z.number().int().positive(), terms: z.string().max(300) });

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** What the API asks. Nothing here decides anything that the checker would not do by itself. */
export function createCheckerServer(checker: Pick<Checker, "confirm" | "late" | "status">, token: string): Server {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    try {
      if (request.method === "GET" && request.url === "/health") return void answer(checker.status === "active" ? 200 : 503, { status: checker.status === "active" ? "ok" : "unavailable" });
      const given = Buffer.from(request.headers.authorization ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void answer(401, { error: "unauthorized" });
      if (request.method !== "POST" || !["/confirm", "/late"].includes(request.url ?? "")) return void answer(404, { error: "not found" });
      const body = await bodyOf(request).catch(() => null);
      const asked = request.url === "/confirm" ? confirmation.safeParse(body) : late.safeParse(body);
      if (!asked.success) return void answer(400, { error: "this request cannot be read" });
      if (request.url === "/late") return void answer(200, await checker.late(asked.data as z.infer<typeof late>));
      const { key, ...text } = asked.data as z.infer<typeof confirmation>;
      answer(200, await checker.confirm(key, text));
    } catch {
      if (!response.headersSent) answer(500, { error: "failed" });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}
