import { type IncomingMessage, type Server, createServer } from "node:http";
import type { Keeper } from "./keeper.js";

/** Larger than any response that the API makes, once it is encrypted. */
const MAX_BODY = 48 * 1024 * 1024;
async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("not an object");
  return body as Record<string, unknown>;
}
const word = /^0x[0-9a-f]{64}$/;

/**
 * Open to everyone, because nothing here rests on who asks: whatever changes anything is signed, or proves itself, and the
 * texts are encrypted. Payers have to reach it when the API is gone. Limits against floods are for whatever stands before it.
 */
export function createKeeperServer(keeper: Keeper): Server {
  const change: Record<string, (body: any) => Promise<unknown>> = {
    "/recorded": ({ payment }) => keeper.recorded(payment), "/refund-receipt": ({ payment }) => keeper.refundReceipt(payment), "/response": ({ bundle, sealed }) => keeper.respond(bundle, sealed), "/list": keeper.list, "/refund": keeper.refund,
    "/unreadable": keeper.unreadable, "/freeze": keeper.freeze, "/checkpoint": keeper.checkpoint, "/reopen": keeper.reopen,
  };
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" }).end(JSON.stringify(body));
    try {
      const url = new URL(request.url ?? "/", "http://keeper");
      const [, name = "", id = ""] = url.pathname.split("/");
      if (request.method === "GET") {
        if (url.pathname === "/health") return void answer(200, { status: await keeper.state().then(({ frozen, seq }) => (frozen === null && seq > 0 ? "ok" : "stopped"), () => "unavailable") });
        if (url.pathname === "/state") return void answer(200, await keeper.state());
        if (url.pathname === "/lists") return void answer(200, await keeper.lists());
        if (url.pathname === "/entries") return void answer(200, await keeper.entries(Math.max(0, Math.min(Number(url.searchParams.get("after")) || 0, Number.MAX_SAFE_INTEGER))));
        if (name === "text" && word.test(id)) return void answer(200, { sealed: await keeper.text(id) });
        if (name === "archive" && word.test(id)) return void answer(200, { text: await keeper.archive(id) });
      }
      const act = request.method === "POST" ? change[url.pathname] : undefined;
      if (!act) return void answer(404, { error: "not found" });
      const body = await bodyOf(request).catch(() => null);
      if (!body || (["/recorded", "/refund-receipt"].includes(url.pathname) && !word.test(String(body.payment)))) return void answer(400, { error: "this request cannot be read" });
      answer(200, await act(body));
    } catch {
      if (!response.headersSent) answer(500, { error: "failed" });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}
