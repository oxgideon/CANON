import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { z } from "zod";
import type { Checker } from "./checker.js";
import type { ReleaseRequest } from "@canon/api/release";

/** Larger than any response that the API makes. */
const MAX_BODY = 80 * 1024 * 1024;
/** What operators signed names every outcome that was lost, and no text. Anyone can send one. */
const MAX_SIGNED = 1024 * 1024;
const key = z.string().max(300);
const confirmation = z.strictObject({ key, text: z.string().optional(), endpoint: z.string().max(100).optional(), attestation: z.string().max(10_000).optional() });
const word = z.string().regex(/^0x[0-9a-f]{64}$/);
const release = z.strictObject({ key, proposal: z.record(z.string(), z.union([z.string(), z.number()])), apiSignature: z.string().max(300), text: z.string(), sealed: z.string(), binding: z.strictObject({ api: z.string().max(300), deployment: z.string().max(100), epoch: z.string().max(100) }), secret: word });
const late = z.strictObject({ key, validBefore: z.number().int().positive(), terms: z.string().max(300) });

async function bodyOf(request: IncomingMessage, most = MAX_BODY): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > most) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** What the API asks. Nothing here decides anything that the checker would not do by itself. */
export function createCheckerServer(checker: Pick<Checker, "confirm" | "late" | "release" | "reopen" | "status">, token: string): Server {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    try {
      if (request.method === "GET" && request.url === "/health") return void answer(checker.status === "active" ? 200 : 503, { status: checker.status === "active" ? "ok" : "unavailable" });
      // Open to everyone, because it does only what two operators signed.
      if (request.method === "POST" && request.url === "/reopen") return void answer(200, await checker.reopen((await bodyOf(request, MAX_SIGNED)) as never));
      const given = Buffer.from(request.headers.authorization ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void answer(401, { error: "unauthorized" });
      if (request.method !== "POST" || !["/confirm", "/late", "/release"].includes(request.url ?? "")) return void answer(404, { error: "not found" });
      const body = await bodyOf(request).catch(() => null);
      const asked = request.url === "/confirm" ? confirmation.safeParse(body) : request.url === "/release" ? release.safeParse(body) : late.safeParse(body);
      if (!asked.success) return void answer(400, { error: "this request cannot be read" });
      if (request.url === "/late") return void answer(200, await checker.late(asked.data as z.infer<typeof late>));
      if (request.url === "/release") return void answer(200, await checker.release(asked.data as unknown as ReleaseRequest));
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
