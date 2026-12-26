/**
 * The one door of the staging stack. Everything else listens on this machine only.
 *   /       the website       /api/   the API and its MCP server       /rpc   the test chain, without anvil's own commands
 *
 * With `password`, nobody gets anything without it. With `public`, visitors get the website and what its pages need, within
 * limits. Whatever is not named here still needs the password.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer, request as forward } from "node:http";
import { BlockList, isIP } from "node:net";
import { TRANSFER_WITH_AUTHORIZATION } from "@canon/core/pay";
import { type Address, type Hex, type LocalAccount, getAddress, isAddressEqual } from "viem";
import { callerOf } from "../src/callers.js";

/** Where the parts of the stack listen. Until they are known, visitors see that it is starting. */
export interface Targets { web: string; api: string; rpc: string }
/**
 * The website pays with a key that every visitor can read. So it gets one whose address has nothing: a ticket, that only
 * asks for a payment. The wallet that pays signs here, and its key never leaves this process.
 */
export interface DemoWallet { ticket: Address; payer: LocalAccount; chainId: number; asset: Address; vault: Address; most: bigint }
export interface GatewayOptions extends Partial<Targets> {
  host: string; port: number; password: string | null; access?: "password" | "public"; wallet?: DemoWallet; limits?: Partial<typeof LIMITS>;
  /** What a visitor may read on the chain: calls to the register, and the events of both. */
  contracts?: { register: Address; token: Address };
}

/** A minute, for one visitor and for all together. People in one office are often one visitor. The last one is for a day. */
export const LIMITS = {
  page: [600, 3000], read: [300, 1200], call: [60, 240], pay: [12, 40], chain: [600, 2400], guess: [10, 300], payDaily: [300, 1500],
} satisfies Record<string, [number, number]>;
type Limit = keyof typeof LIMITS;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** So that nobody can fill the memory by changing address. Whoever comes after these shares one count. */
const MAX_VISITORS = 5_000;

export class Limiter {
  #counts = new Map<string, { until: number; all: number; each: Map<string, number> }>();
  constructor(private readonly limits: Record<Limit, [number, number]>, private readonly now: () => number = Date.now) {}
  #at(limit: Limit) {
    let count = this.#counts.get(limit);
    if (!count || count.until <= this.now()) this.#counts.set(limit, (count = { until: this.now() + (limit === "payDaily" ? DAY : MINUTE), all: 0, each: new Map() }));
    return count;
  }
  /** The seconds to wait, or 0 if there is room for `n` more. */
  full(limit: Limit, visitor: string, n = 1): number {
    const count = this.#at(limit);
    const who = count.each.has(visitor) || count.each.size < MAX_VISITORS ? visitor : "others";
    const [each, all] = this.limits[limit];
    return (count.each.get(who) ?? 0) + n > each || count.all + n > all ? Math.max(1, Math.ceil((count.until - this.now()) / 1000)) : 0;
  }
  take(limit: Limit, visitor: string, n = 1): number {
    const wait = this.full(limit, visitor, n);
    if (wait) return wait;
    const count = this.#at(limit);
    const who = count.each.has(visitor) || count.each.size < MAX_VISITORS ? visitor : "others";
    count.each.set(who, (count.each.get(who) ?? 0) + n);
    count.all += n;
    return 0;
  }
}

const PROXIES = new BlockList();
for (const [net, prefix] of [["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) PROXIES.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [["::1", 128], ["fc00::", 7]] as const) PROXIES.addSubnet(net, prefix, "ipv6");
/**
 * Whom to count a request for. X-Forwarded-For is never read, because anybody can write into it. X-Real-IP is what the
 * hosting service says, so it counts only if the connection comes from a private address, as the one of its proxy does. If it
 * is not one single address, all such requests are one visitor. The limits for all together hold whatever anybody sends.
 */
export function visitorOf(peer: string | undefined, realIp: string | string[] | undefined): string {
  const from = (peer ?? "").replace(/^::ffff:(?=\d+\.)/i, "");
  const isProxy = isIP(from) !== 0 && PROXIES.check(from, isIP(from) === 4 ? "ipv4" : "ipv6");
  if (!isProxy || realIp === undefined) return isIP(from) ? callerOf(from, []).unit : "unknown";
  return typeof realIp === "string" && isIP(realIp.trim()) ? callerOf(realIp.trim(), []).unit : "unknown";
}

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

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const VISITOR_BATCH = 20;
const VISITOR_METHODS: ReadonlySet<string> = new Set([
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_call", "eth_getLogs",
]);
/** What a visitor may ask the chain: only what the page needs to check a response by itself, and nothing that makes it work hard. */
export function visitorRpcProblem(call: unknown, contracts: GatewayOptions["contracts"]): string | null {
  const wrong = rpcProblem(call);
  if (wrong) return wrong;
  const { method, params = [] } = call as { method: string; params?: unknown[] };
  const closed = "This is not available in the public demo";
  if (!VISITOR_METHODS.has(method)) return closed;
  const [first, second] = params;
  const names = (allowed: string[]) => isObject(first) && Object.keys(first).every((name) => allowed.includes(name));
  const isOne = (...of: (Address | undefined)[]) => isObject(first) && of.some((a) => a && a.toLowerCase() === String(first.to ?? first.address).toLowerCase());
  if (method === "eth_getBlockByNumber" && second !== false) return closed;
  if (method === "eth_call" && !(names(["to", "data"]) && isOne(contracts?.register) && String((first as { data?: unknown }).data).length <= 1_000)) return closed;
  if (method === "eth_getLogs" && !(names(["address", "topics", "fromBlock", "toBlock"]) && isOne(contracts?.register, contracts?.token))) return closed;
  return null;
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

type Sent = { status: number; code: string; message: string; wait?: number };
/** In the shape of the API's own errors, so that the website shows the message. Never one for which a browser asks its visitor for a password. */
const refuse = (response: ServerResponse, { status, code, message, wait }: Sent) => {
  if (wait) response.setHeader("retry-after", String(wait));
  response.setHeader("cache-control", "no-store");
  json(response, status, { error: { code, message } });
};
const CLOSED: Sent = { status: 403, code: "NOT_IN_PUBLIC_DEMO", message: "This is not available in the public demo" };
const busy = (wait: number, what = "requests"): Sent => ({ status: 429, code: "RATE_LIMITED", message: `Too many ${what} in the public demo. Try again in ${wait > 120 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}`, wait });

const json = (response: ServerResponse, status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const STARTING = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="3">
<title>TEST | KYRO is starting</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101A12;color:#F4F6F0;font:16px/1.5 system-ui,sans-serif}main{max-width:26rem;padding:2rem;text-align:center}
h1{font-size:1.5rem;margin:1rem 0 .5rem}p{margin:0;opacity:.8}i{display:inline-block;width:2rem;height:2rem;border:3px solid #ffffff33;border-top-color:#C6FF3D;border-radius:50%;animation:s 1s linear infinite}
@keyframes s{to{transform:rotate(1turn)}}@media(prefers-reduced-motion:reduce){i{animation:none}}</style></head>
<body><main role="status"><i aria-hidden="true"></i><h1>KYRO is starting</h1><p>The demo sleeps when nobody uses it. It is ready in under a minute, and this page opens it by itself.</p></main></body></html>`;
function starting(incoming: IncomingMessage, response: ServerResponse): void {
  response.setHeader("retry-after", "3");
  if (!/\btext\/html\b/.test(incoming.headers.accept ?? "")) return refuse(response, { status: 503, code: "STARTING", message: "KYRO is starting. Try again in a moment", wait: 3 });
  response.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }).end(STARTING);
}

const VISITOR_HEADERS = /^(host|accept|accept-language|accept-encoding|content-type|user-agent|if-none-match|if-modified-since|range|rsc|next-router-[a-z-]+|next-url|origin|payment-signature|x-canon-retrieval-nonce)$/;
interface Passing { body?: string | null; headers?: Record<string, string>; visitor?: string }
function pass(incoming: IncomingMessage, response: ServerResponse, target: string, path: string, { body, headers: more, visitor }: Passing = {}): void {
  const to = new URL(target);
  // The password is for this door, and nobody behind it has to see it.
  const { authorization: _, connection: __, ...all } = incoming.headers;
  const headers = visitor === undefined ? all : Object.fromEntries(Object.entries(all).filter(([name]) => VISITOR_HEADERS.test(name)));
  Object.assign(headers, more);
  headers["x-forwarded-for"] = visitor ?? [headers["x-forwarded-for"], incoming.socket.remoteAddress].filter(Boolean).join(", ");
  if (body !== undefined) {
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    if (body !== null) headers["content-length"] = String(Buffer.byteLength(body));
  }
  const outgoing = forward({ host: to.hostname, port: to.port, method: incoming.method, path, headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
  });
  outgoing.on("error", () => (response.headersSent ? response.destroy() : json(response, 502, { error: { code: "STAGING_DOWN", message: "This part of the staging stack is not running" } })));
  response.on("close", () => outgoing.destroy());
  if (body === undefined) incoming.pipe(outgoing);
  else {
    incoming.resume();
    outgoing.end(body ?? undefined);
  }
}

/** The body as text, or null if it is over the limit. */
async function read(incoming: IncomingMessage, most: number): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of incoming) {
    size += (part as Buffer).length;
    if (size > most) return null;
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function rpc(incoming: IncomingMessage, response: ServerResponse, target: string, visitor?: { contracts: GatewayOptions["contracts"]; take: (n: number) => number }): Promise<void> {
  if (incoming.method !== "POST") return void json(response, 405, { error: "POST only" });
  const text = await read(incoming, visitor ? MAX_RPC_BYTES / 8 : MAX_RPC_BYTES);
  if (text === null) return void json(response, 413, { error: "Too large" });
  let asked: unknown;
  try {
    asked = JSON.parse(text);
  } catch {
    return void json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON" } });
  }
  const calls = Array.isArray(asked) ? asked : [asked];
  const most = visitor ? VISITOR_BATCH : MAX_BATCH;
  const problem = calls.length === 0 || calls.length > most ? `Between 1 and ${most} calls at once` : calls.map((call) => (visitor ? visitorRpcProblem(call, visitor.contracts) : rpcProblem(call))).find(Boolean);
  // One call that is refused refuses all of them, so nothing gets through in the company of others.
  if (problem) return void json(response, 403, { jsonrpc: "2.0", id: (calls[0] as { id?: unknown } | null)?.id ?? null, error: { code: -32601, message: problem } });
  const wait = visitor?.take(calls.length);
  if (wait) return refuse(response, busy(wait));
  // What was checked is what is sent: written again, so that a name given twice cannot mean something else to the chain.
  pass(incoming, response, target, "/", { body: JSON.stringify(asked), ...(visitor && { visitor: "127.0.0.1" }) });
}

/** The endpoints that take a payment. */
const PAID: Record<string, string> = { "/api/v1/normalize": "POST", "/api/v1/quote": "GET", "/api/v1/dex/liquidity": "GET", "/api/v1/wallet/state": "GET", "/api/v1/tx/decode": "GET" };
const READ = /^\/api\/(v1\/(stats|operators|oracle\/info|receipts(\/[\w-]{1,64})?)|openapi\.json|llms\.txt)$/;
const MAX_VISITOR_BYTES = 128 * 1024;

type Authorization = Record<"from" | "to" | "value" | "validAfter" | "validBefore" | "nonce", string>;
/**
 * Has the wallet sign what the ticket asks for, and nothing else than a small payment to this stack's own vault on the test
 * chain. The nonce stays, so the page still gets the response to its own request. The same request gives the same
 * signature again, so asking twice cannot pay twice. Null if it is not the ticket that asks.
 */
export async function payFor(header: string, wallet: DemoWallet): Promise<string | Sent | null> {
  const wrong: Sent = { status: 400, code: "INVALID_REQUEST", message: "This is not a payment that the demo's test wallet makes" };
  let payment: { payload?: { authorization?: Authorization }; accepted?: Record<string, unknown> };
  try {
    payment = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    return wrong;
  }
  const asked = payment?.payload?.authorization;
  if (!isObject(asked) || !isObject(payment.accepted)) return wrong;
  if (String(asked.from).toLowerCase() !== wallet.ticket.toLowerCase()) return null;
  const { chainId, asset, vault, most, payer } = wallet;
  const number = (text: unknown) => (typeof text === "string" && /^\d{1,20}$/.test(text) ? BigInt(text) : null);
  const [value, validAfter, validBefore] = [number(asked.value), number(asked.validAfter), number(asked.validBefore)];
  const { network, asset: token, payTo, extra } = payment.accepted;
  const same = (a: unknown, b: Address) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && isAddressEqual(a as Address, b);
  const { name, version } = (isObject(extra) ? extra : {}) as { name?: unknown; version?: unknown };
  if (value === null || value < 1n || value > most || validAfter !== 0n || validBefore === null || !/^0x[0-9a-f]{64}$/i.test(String(asked.nonce))) return wrong;
  if (network !== `eip155:${chainId}` || !same(token, asset) || !same(payTo, vault) || !same(asked.to, vault) || typeof name !== "string" || typeof version !== "string") return wrong;
  const message = { from: getAddress(payer.address), to: getAddress(vault), value, validAfter, validBefore, nonce: asked.nonce as Hex };
  const signature = await payer.signTypedData({ domain: { name, version, chainId, verifyingContract: getAddress(asset) }, types: TRANSFER_WITH_AUTHORIZATION, primaryType: "TransferWithAuthorization", message });
  const authorization = { ...message, value: String(value), validAfter: "0", validBefore: String(validBefore) };
  return Buffer.from(JSON.stringify({ ...payment, payload: { signature, authorization } })).toString("base64");
}

export async function startGateway(options: GatewayOptions) {
  const { password, contracts, access = "password" } = options;
  let { wallet } = options;
  let targets: Targets | null = options.web && options.api && options.rpc ? { web: options.web, api: options.api, rpc: options.rpc } : null;
  let readable = contracts;
  const isPublic = access === "public";
  if (isPublic && (password?.length ?? 0) < 12) throw new Error("The public demo needs a password of at least 12 characters, for everything that is not public");
  const limiter = new Limiter({ ...LIMITS, ...options.limits });

  const answer = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = incoming.url ?? "/";
    const path = url.split("?")[0] as string;
    const visitor = visitorOf(incoming.socket.remoteAddress, incoming.headers["x-real-ip"]);
    if (isPublic) response.setHeader("x-robots-tag", "noindex, nofollow");
    if (path === "/healthz") {
      if (!targets) return starting(incoming, response);
      // The hosting service's own question has no visitor's address, and must get its answer also while the limits are used up.
      const wait = isPublic && incoming.headers["x-real-ip"] !== undefined ? limiter.take("read", visitor) : 0;
      if (wait) return refuse(response, busy(wait));
      return pass(incoming, response, targets.api, "/health", isPublic ? { body: null, visitor } : {});
    }
    const { authorization } = incoming.headers;
    // Without limits here, a public door would be a place to guess the password.
    const mayTry = !isPublic || (authorization !== undefined && !limiter.full("guess", visitor));
    const isKnown = mayTry && isAllowed(authorization, password);
    if (isPublic && mayTry && !isKnown) limiter.take("guess", visitor);
    if (!isPublic && !isKnown) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="KYRO test environment", charset="UTF-8"', "content-type": "text/plain" }).end("This test environment needs the shared password");
      return;
    }
    if (!targets) return starting(incoming, response);

    const isApi = path === "/api" || path.startsWith("/api/");
    const inApi = url.slice(4).replace(/^(?!\/)/, "/");
    const over = (limit: Limit, n = 1, what?: string) => {
      const wait = isKnown ? 0 : limiter.take(limit, visitor, n);
      if (wait) refuse(response, busy(wait, what));
      return wait > 0;
    };
    if (path === "/rpc") return rpc(incoming, response, targets.rpc, isKnown ? undefined : { contracts: readable, take: (n) => limiter.take("chain", visitor, n) });
    if (!isApi) {
      if (isKnown) return pass(incoming, response, targets.web, url);
      // Making other sizes of pictures is work, and the website never asks for it.
      if (!["GET", "HEAD"].includes(incoming.method ?? "") || path.startsWith("/_next/image")) return refuse(response, CLOSED);
      return over("page") ? undefined : pass(incoming, response, targets.web, url, { body: null, visitor });
    }

    // The ticket is for everybody who has the website, so these count for all of them.
    const signed = incoming.headers["payment-signature"];
    const isPaid = PAID[path] === incoming.method;
    let more: Record<string, string> | undefined;
    const pay = async (): Promise<boolean> => {
      if (!isPaid || signed === undefined || !wallet) return true;
      const paying = typeof signed === "string" ? await payFor(signed, wallet) : null;
      if (paying === null && isKnown) return true; // Somebody with the password and a wallet of their own.
      if (paying === null) return refuse(response, { status: 403, code: "PAYMENT_MISMATCH", message: "This payment is not from the demo's test wallet as it is now. The demo may have started again: reload the page" }), false;
      if (typeof paying !== "string") return refuse(response, paying), false;
      const wait = limiter.full("payDaily", visitor) || limiter.take("pay", visitor);
      if (wait) return refuse(response, busy(wait, "payments")), false;
      limiter.take("payDaily", visitor);
      more = { "payment-signature": paying };
      return true;
    };
    if (isKnown) return (await pay()) ? pass(incoming, response, targets.api, inApi, { headers: more }) : undefined;

    if (incoming.method === "GET" && READ.test(path)) return over("read") ? undefined : pass(incoming, response, targets.api, inApi, { body: null, visitor });
    const isCheck = incoming.method === "POST" && path === "/api/v1/verify";
    if (!isPaid && !isCheck) return refuse(response, CLOSED);
    if (over("call")) return;
    if (incoming.method === "GET") return (await pay()) ? pass(incoming, response, targets.api, inApi, { body: null, headers: more, visitor }) : undefined;
    const text = await read(incoming, MAX_VISITOR_BYTES);
    if (text === null) return refuse(response, { status: 413, code: "PAYLOAD_TOO_LARGE", message: `The public demo takes at most ${MAX_VISITOR_BYTES / 1024} KB` });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refuse(response, { status: 400, code: "INVALID_REQUEST", message: "Not JSON" });
    }
    // Everything but a document that comes along makes this server fetch something from the internet.
    if (isPaid && !(isObject(body) && typeof body.content === "string" && ["url", "cik", "ticker"].every((name) => !(name in body))))
      return refuse(response, { ...CLOSED, message: "The public demo reads only a document that you paste. Fetching one from an address or from the SEC is not available" });
    if (await pay()) pass(incoming, response, targets.api, inApi, { body: JSON.stringify(body), headers: { ...more, "content-type": "application/json" }, visitor });
  };
  const server = createServer({ requestTimeout: 60_000, headersTimeout: 20_000 }, (incoming, response) => void answer(incoming, response).catch(() => response.destroy()));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(options.port, options.host, resolve));
  return {
    port: (server.address() as { port: number }).port,
    /** From now on it passes requests on. */
    open(ready: Targets & Pick<GatewayOptions, "wallet" | "contracts">): void {
      ({ wallet, contracts: readable } = ready);
      targets = ready;
    },
    close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))),
  };
}
