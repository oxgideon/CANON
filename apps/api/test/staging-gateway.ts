/**
 * The one door of the staging stack. Everything else listens on this machine only.
 *   /       the website       /api/   the API and its MCP server       /rpc   the test chain, without anvil's own commands
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer, request as forward } from "node:http";

export interface GatewayOptions { host: string; port: number; web: string; api: string; rpc: string; password: string | null }

/**
 * What the website, the agents and a wallet need: reading, and sending a transaction that somebody has signed already. Not
 * here: `anvil_*`, `evm_*`, `hardhat_*`, `debug_*`, and `eth_sendTransaction`, with which anybody could act as any account.
 */
export const RPC_METHODS: ReadonlySet<string> = new Set([
  "web3_clientVersion", "net_version", "eth_chainId", "eth_syncing", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getLogs",
  "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getTransactionCount", "eth_getBalance", "eth_getCode", "eth_getStorageAt",
  "eth_call", "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_sendRawTransaction",
]);
const MAX_BATCH = 50;
const MAX_RPC_BYTES = 256 * 1024;
/** eth_call and eth_estimateGas also take a third and fourth value that replace the state. Nobody here needs them. */
const PARAMETERS: Record<string, number> = { eth_call: 2, eth_estimateGas: 2 };

/** The error for a call that is not let through, or null. */
export function rpcProblem(call: unknown): string | null {
  const { method, params } = (call ?? {}) as { method?: unknown; params?: unknown };
  if (typeof call !== "object" || Array.isArray(call) || typeof method !== "string") return "Not a JSON-RPC call";
  if (!RPC_METHODS.has(method)) return "This method is not available on the staging chain";
  if (params !== undefined && !Array.isArray(params)) return "Parameters must be a list";
  return params && params.length > (PARAMETERS[method] ?? 8) ? "Too many parameters" : null;
}

const digest = (text: string) => createHash("sha256").update(text).digest();
/** Any user name, with the shared password. */
export function isAllowed(header: string | undefined, password: string | null): boolean {
  if (password === null) return true;
  const [, encoded] = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? "") ?? [];
  if (!encoded) return false;
  const text = Buffer.from(encoded, "base64").toString("utf8");
  return timingSafeEqual(digest(text.slice(text.indexOf(":") + 1)), digest(password));
}

const json = (response: ServerResponse, status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

function pass(incoming: IncomingMessage, response: ServerResponse, target: string, path: string, body?: string): void {
  const to = new URL(target);
  // The password is for this door, and nobody behind it has to see it.
  const { authorization: _, connection: __, ...headers } = incoming.headers;
  headers["x-forwarded-for"] = [headers["x-forwarded-for"], incoming.socket.remoteAddress].filter(Boolean).join(", ");
  if (body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(body));
    delete headers["transfer-encoding"];
  }
  const outgoing = forward({ host: to.hostname, port: to.port, method: incoming.method, path, headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
  });
  outgoing.on("error", () => (response.headersSent ? response.destroy() : json(response, 502, { error: { code: "STAGING_DOWN", message: "This part of the staging stack is not running" } })));
  response.on("close", () => outgoing.destroy());
  if (body === undefined) incoming.pipe(outgoing);
  else outgoing.end(body);
}

async function rpc(incoming: IncomingMessage, response: ServerResponse, target: string): Promise<void> {
  if (incoming.method !== "POST") return void json(response, 405, { error: "POST only" });
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of incoming) {
    size += (part as Buffer).length;
    if (size > MAX_RPC_BYTES) return void json(response, 413, { error: "Too large" });
    parts.push(part as Buffer);
  }
  let asked: unknown;
  try {
    asked = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return void json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON" } });
  }
  const calls = Array.isArray(asked) ? asked : [asked];
  const problem = calls.length === 0 || calls.length > MAX_BATCH ? `Between 1 and ${MAX_BATCH} calls at once` : calls.map(rpcProblem).find(Boolean);
  // One call that is refused refuses all of them, so nothing gets through in the company of others.
  if (problem) return void json(response, 403, { jsonrpc: "2.0", id: (calls[0] as { id?: unknown } | null)?.id ?? null, error: { code: -32601, message: problem } });
  // What was checked is what is sent: written again, so that a name given twice cannot mean something else to the chain.
  pass(incoming, response, target, "/", JSON.stringify(asked));
}

export async function startGateway(options: GatewayOptions) {
  const server = createServer((incoming, response) => {
    const url = incoming.url ?? "/";
    const path = url.split("?")[0] as string;
    if (path === "/healthz") return pass(incoming, response, options.api, "/health");
    if (!isAllowed(incoming.headers.authorization, options.password)) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="CANON test environment", charset="UTF-8"', "content-type": "text/plain" }).end("This test environment needs the shared password");
      return;
    }
    if (path === "/rpc") return void rpc(incoming, response, options.rpc).catch(() => response.destroy());
    if (path === "/api" || path.startsWith("/api/")) return pass(incoming, response, options.api, url.slice(4).replace(/^(?!\/)/, "/"));
    return pass(incoming, response, options.web, url);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.port, options.host, resolve));
  return { port: (server.address() as { port: number }).port, close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))) };
}
