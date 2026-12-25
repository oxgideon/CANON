/** For the server only: passes a request of this website on to the staging backend, and adds the password there. */
import { backendOf } from "./hosted";

/** What the API reads. Everything else stays here, above all cookies: one of them lets its owner into the preview. */
const TO_BACKEND = /^(accept|content-type|last-event-id|payment-signature|x-payment|x-canon-.+|mcp-.+)$/;
const TO_BROWSER = /^(content-type|retry-after|payment-required|payment-response|x-canon-.+|mcp-.+)$/;
const TIMEOUT_MS = 55_000;

const only = (headers: Headers, names: RegExp) => new Headers([...headers].filter(([name]) => names.test(name)));
const failed = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });

export async function toBackend(request: Request, env: Record<string, string | undefined> = process.env): Promise<Response> {
  const backend = backendOf(env);
  if (!backend) return failed(503, "NO_BACKEND", "This website is not connected to a backend");
  const { pathname, search } = new URL(request.url);
  if (!/^\/(api(\/|$)|rpc$)/.test(pathname)) return failed(404, "NOT_FOUND", "Not found");
  const headers = only(request.headers, TO_BACKEND);
  headers.set("authorization", backend.authorization);
  try {
    const answer = await fetch(backend.origin + pathname + search, {
      method: request.method, headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
      // Not followed, because the password would go along.
      redirect: "manual", cache: "no-store", signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    // Passed on, a 401 would make the browser ask its visitor for the backend's password.
    if (answer.status === 401 || (answer.status >= 300 && answer.status < 400)) {
      await answer.body?.cancel();
      return failed(502, "BACKEND_REFUSED", "The backend did not let this website in");
    }
    const back = only(answer.headers, TO_BROWSER);
    // A response that somebody paid for must not stay in a cache that others are served from.
    back.set("cache-control", "no-store");
    return new Response(answer.body, { status: answer.status, headers: back });
  } catch {
    return failed(502, "BACKEND_DOWN", "The backend could not be reached");
  }
}
